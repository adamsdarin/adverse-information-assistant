// Regression tests for the November 2026 security review (AD-1, AD-2): the hosted
// Worker's rate limit counts JSON-RPC messages, and its rate-limit namespace is
// its own. Each test fails on the code before the fix and passes after it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { chargeLimit, messageCount } from '../../mcp/http.js';
import { MAX_BATCH, MAX_TOOL_CALLS_PER_BATCH, RATE_LIMIT } from '../../mcp/server.js';
import worker, { resetWorkerCache } from '../../mcp/worker.js';
import { fixtureReleaseDir, makeShardEnv, ROOT } from './helpers.mjs';

const URL_ = 'https://fsotools.ai/adverse/mcp';
const post = (body) =>
  new Request(URL_, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.7' }, body: JSON.stringify(body) });
const findCall = (id) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'find_decisions', arguments: { guidelines: ['G'] } } });

function fakeAssets(dir) {
  return {
    async fetch(url) {
      try {
        return new Response(await readFile(join(dir, decodeURI(new URL(url).pathname.slice(1)))));
      } catch {
        return new Response('not found', { status: 404 });
      }
    },
  };
}

/** A limiter that grants `allow` units per key and counts every call, like the Rate Limiting binding. */
function countingLimiter(allow = Infinity) {
  const calls = new Map();
  return {
    calls,
    async limit({ key }) {
      const n = (calls.get(key) ?? 0) + 1;
      calls.set(key, n);
      return { success: n <= allow };
    },
  };
}

/** Wrap a shard so every statement it prepares is counted. */
function counted(shard, counter) {
  return new Proxy(shard, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          counter.n += 1;
          return target.prepare(sql);
        };
      }
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

function env({ limiter, counter = { n: 0 } }) {
  const shards = makeShardEnv();
  return {
    ASSETS: fakeAssets(fixtureReleaseDir()),
    MCP_LIMIT: limiter,
    S1: counted(shards.S1, counter),
    S2: counted(shards.S2, counter),
    S3: counted(shards.S3, counter),
    RELEASE_ID: 'synthetic-test-release',
  };
}

test('AD-1: a full batch of 20 messages costs 20 units of the rate limit', async () => {
  resetWorkerCache();
  const limiter = countingLimiter();
  // A batch may carry at most MAX_TOOL_CALLS_PER_BATCH tools/call messages, so the rest are pings.
  const batch = Array.from({ length: MAX_BATCH }, (_, i) =>
    i < MAX_TOOL_CALLS_PER_BATCH ? findCall(i) : { jsonrpc: '2.0', id: i, method: 'ping' });
  const res = await worker.fetch(post(batch), env({ limiter }));
  assert.equal(res.status, 200);
  const out = await res.json();
  assert.equal(out.length, MAX_BATCH);
  assert.ok(out.every((r) => r.result && !r.error));
  const searches = out.filter((r) => r.id < MAX_TOOL_CALLS_PER_BATCH);
  assert.equal(searches.length, MAX_TOOL_CALLS_PER_BATCH);
  assert.ok(searches.every((r) => r.result.isError === false));
  assert.equal(limiter.calls.get('198.51.100.7'), MAX_BATCH);
  resetWorkerCache();
});

test('AD-1: a batch larger than what is left of the limit is refused before any D1 statement runs', async () => {
  resetWorkerCache();
  const counter = { n: 0 };
  const e = env({ limiter: countingLimiter(10), counter });
  const res = await worker.fetch(post(Array.from({ length: MAX_BATCH }, (_, i) => findCall(i))), e);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const body = await res.json();
  assert.equal(body.error.code, -32000);
  assert.match(body.error.message, /each message of a batch counts/);
  assert.equal(counter.n, 0);
  resetWorkerCache();
});

test('AD-1: one message costs one unit; a batch the server refuses costs one', async () => {
  resetWorkerCache();
  const limiter = countingLimiter();
  const res = await worker.fetch(post({ jsonrpc: '2.0', id: 1, method: 'ping' }), env({ limiter }));
  assert.equal(res.status, 200);
  assert.equal(limiter.calls.get('198.51.100.7'), 1);
  assert.equal(messageCount([], MAX_BATCH), 1);
  assert.equal(messageCount(Array.from({ length: MAX_BATCH + 1 }), MAX_BATCH), 1);
  assert.equal(messageCount([1, 2, 3], MAX_BATCH), 3);
  assert.equal(await chargeLimit(undefined, 'k', 4), true);
  assert.match(RATE_LIMIT.counts, /each JSON-RPC message/);
  resetWorkerCache();
});

test('AD-2: the Worker has its own rate-limit namespace, not another fsotools.ai Worker\'s', async () => {
  // Rate-limit bindings that share a namespace_id share counters across Workers on the account.
  // In use elsewhere (their wrangler configs, 2026-11-12): 4201 doha-decision-search,
  // 4202 doha-atlas-mcp, 4203 and 4204 fso-question-bot-mcp, 4205 clearance-question-mcp,
  // 4301-4322 the consultant directory.
  const OTHERS = new Set(['4201', '4202', '4203', '4204', '4205', '4301', '4302', '4311', '4312', '4321', '4322']);
  const config = await readFile(join(ROOT, 'mcp', 'wrangler.jsonc'), 'utf-8');
  const ids = [...config.matchAll(/"namespace_id"\s*:\s*"(\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 1);
  assert.equal(OTHERS.has(ids[0]), false, `namespace_id ${ids[0]} is another Worker's`);
});
