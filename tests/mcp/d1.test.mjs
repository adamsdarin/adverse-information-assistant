// The D1 statements in mcp/d1.js return what the ones they replaced returned,
// and the counts, which read every decision row, run only for the tools that report them.

import test from 'node:test';
import assert from 'node:assert/strict';

import { decisionText, findDecisions } from '../../mcp/d1.js';
import { createAdverseMcpServer } from '../../mcp/server.js';
import { callTool, fixtureRelease, makeShard, makeShardEnv } from './helpers.mjs';

const LETTERS = [...'ABCDEFGHIJKLM'];
let seed = 7;
const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;

/** 900 synthetic decisions on three shards: ties on score and case number, unparsed outcomes, both eras. */
function bigShards() {
  const outcomes = ['approved', 'denied', 'denied', 'remanded', null, 'other'];
  const shard = (s) =>
    makeShard(
      Array.from({ length: 300 }, (_, i) => {
        const caseId = `9${s}-${String(10000 + rnd(120)).padStart(5, '0')}`;
        const codes = LETTERS.filter((l) => rnd(l === 'F' ? 2 : 6) === 0).join(',');
        return { decision_id: `${caseId}.h${i + 1}`, document_id: `doc-${s}-${i}`, case_id: caseId, level: 'h1', family: 'hearing', outcome: outcomes[rnd(6)], codes, era: rnd(4) ? 'POST_SEAD_4' : 'PRE_SEAD_4', parts: 1 };
      }),
    );
  return { S1: shard(1), S2: shard(2), S3: shard(3) };
}

/** findDecisions as it was: one count and three ranked scans per shard, then the same merge. */
async function legacyFind(env, want, { limit, includePreSead4, excluded }) {
  const n = want.length;
  const like = want.map((_, i) => `(',' || guideline_codes || ',') LIKE ?${i + 1}`);
  const score = `(${like.map((c) => `(CASE WHEN ${c} THEN 1 ELSE 0 END)`).join(' + ')}) * 10 + (CASE WHEN era = 'POST_SEAD_4' THEN 5 ELSE 0 END)` +
    ` - abs((CASE WHEN guideline_codes IS NULL OR guideline_codes = '' THEN 0 ELSE (length(guideline_codes) + 1) / 2 END) - ${n})`;
  const era = includePreSead4 ? '' : " AND era = 'POST_SEAD_4'";
  const binds = want.map((g) => `%,${g},%`);
  const by = { approved: [], denied: [], remanded: [] };
  let matched = 0;
  for (const db of [env.S1, env.S2, env.S3]) {
    matched += (await db.prepare(`SELECT count(*) AS n FROM decisions WHERE (${like.join(' OR ')}) AND outcome IN ('approved', 'denied', 'remanded')${era}`).bind(...binds).all()).results[0].n;
    for (const outcome of Object.keys(by)) {
      const sql = `SELECT *, ${score} AS score FROM decisions WHERE (${like.join(' OR ')}) AND outcome = ?${n + 1}${era} ORDER BY score DESC, case_id ASC LIMIT ?${n + 2}`;
      by[outcome].push(...(await db.prepare(sql).bind(...binds, outcome, Math.max(24, limit * 4)).all()).results);
    }
  }
  for (const k of Object.keys(by)) {
    by[k] = by[k].filter((r) => !excluded.has(r.document_id) || (includePreSead4 && r.era === 'PRE_SEAD_4'));
    by[k].sort((a, b) => b.score - a.score || a.case_id.localeCompare(b.case_id));
  }
  const out = [];
  while (out.length < limit && (by.denied.length || by.approved.length)) {
    if (by.denied.length) out.push(by.denied.shift());
    if (out.length < limit && by.approved.length) out.push(by.approved.shift());
  }
  out.push(...by.remanded.slice(0, limit - out.length));
  return { matched, ids: out.map((r) => r.decision_id) };
}

test('find_decisions returns the decisions, order and match count of the four scans it replaced', async () => {
  const env = bigShards();
  const wants = [...LETTERS.map((l) => [l]), ['F', 'E'], ['G', 'J', 'H'], ['A', 'M'], LETTERS];
  for (const want of wants) {
    for (const includePreSead4 of [false, true]) {
      for (const [limit, skip] of [[6, 0], [12, 7], [1, 3]]) {
        const excluded = new Set(skip ? Array.from({ length: 900 }, (_, i) => `doc-${1 + (i % 3)}-${Math.floor(i / 3)}`).filter((_, i) => i % skip === 0) : []);
        const opts = { limit, includePreSead4, excluded };
        const got = await findDecisions(env, want, opts);
        const old = await legacyFind(env, want, opts);
        assert.deepEqual({ matched: got.matched_before_exclusions, ids: got.cases.map((c) => c.decision_id) }, old, `${want} ${JSON.stringify([limit, includePreSead4, skip])}`);
      }
    }
  }
});

test('decision text lists part rowids and returns the parts the rowid range returned', async () => {
  const env = makeShardEnv();
  for (const [id, parts, first] of [['90-00001.h1', 2, 1], ['90-00002.h1', 1, 3], ['90-00004.h1', 12, 1]]) {
    const db = id === '90-00004.h1' ? env.S3 : env.S1;
    for (const [from, to] of [[1, 10], [2, 3], [3, 12], [1, 1]]) {
      const last = Math.min(parts, to);
      const legacy = from <= last ? (await db.prepare('SELECT part, body FROM passages WHERE rowid BETWEEN ?1 AND ?2 ORDER BY rowid').bind(first + from - 1, first + last - 1).all()).results : [];
      assert.deepEqual((await decisionText(env, id, from, to)).passages.map((p) => [p.part, p.text]), legacy.map((r) => [r.part, r.body]), `${id} ${from}-${to}`);
    }
  }
});

test('the decision counts run only for the tools that report them, once each', async () => {
  const release = await fixtureRelease();
  const sql = [];
  const spied = (db) => ({ ...db, prepare: (s) => (sql.push(s), db.prepare(s)) });
  const shards = makeShardEnv();
  const server = createAdverseMcpServer(release, { env: { S1: spied(shards.S1), S2: spied(shards.S2), S3: spied(shards.S3) } });
  const unique = () => sql.filter((s) => s.includes('DISTINCT case_id')).length;
  const counts = () => sql.filter((s) => s.includes('AS parsed')).length;
  const found = await callTool(server, 'find_decisions', { guidelines: ['G'] });
  assert.equal(found.out.release.doha_release, 'fixture-shards');
  await callTool(server, 'get_decision_text', { decision_id: '90-00001.h1' });
  assert.deepEqual([unique(), counts()], [0, 0]);
  assert.equal((await callTool(server, 'verify_case', { case_number: '90-00001' })).out.unique_case_count, 5);
  assert.deepEqual([unique(), counts()], [3, 0]);
  for (let i = 0; i < 2; i++) {
    const { counts: c } = (await callTool(server, 'get_release', {})).out.decisions;
    assert.deepEqual([c.total, c.parsed, c.unique_cases], [6, 6, 5]);
  }
  assert.deepEqual([unique(), counts()], [3, 3]);
  assert.equal(sql.filter((s) => s.includes('FROM meta')).length, 3);
});
