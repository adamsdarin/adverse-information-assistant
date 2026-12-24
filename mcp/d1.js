// Every D1 statement the hosted server can run, in one place, so review is a
// diff (design §4). All of them are SELECTs over the Adjudication Atlas's three
// decision-text shards; the Worker holds no writable binding. Inputs reach a
// statement only as bound parameters, and only after server.js has validated
// them against a closed enum or pattern.
//
// Shard schema (doha-decision-search/scripts/build_index.py):
//   decisions(decision_id, document_id, case_id, decision_level,
//             decision_family, outcome, guideline_codes, case_year,
//             decision_date, era, source_url, content_sha256, pages,
//             damaged_chars, first_rowid, parts)
//   passages  FTS5(body, decision_id, part, first_page, last_page, …)
//             rowid = decisions.first_rowid + part - 1
//   meta(key, value)   release_id, metadata_release_id, decisions, passages

export const SHARDS = ['S1', 'S2', 'S3'];
export const MAX_TEXT_PARTS = 10;
export const POST_SEAD4 = 'POST_SEAD_4';
export const PRE_SEAD4 = 'PRE_SEAD_4';
const PARSED_OUTCOMES = ['approved', 'denied', 'remanded'];

const DECISION_COLUMNS =
  'decision_id, document_id, case_id, decision_level, decision_family, outcome, guideline_codes, era, decision_date, source_url, pages, parts';
const OUTCOME_LIST = PARSED_OUTCOMES.map((o) => `'${o}'`).join(', ');

// doha_retrieval.select()'s score, in SQL, over n bound LIKE patterns
// (?1..?n, each '%,X,%'): overlap * 10, + 5 for the post-SEAD 4 era, minus the
// distance between the decision's guideline count and the request's.
const likeClauses = (n) => Array.from({ length: n }, (_, i) => `(',' || guideline_codes || ',') LIKE ?${i + 1}`);
const scoreSql = (n) =>
  `(${likeClauses(n).map((c) => `(CASE WHEN ${c} THEN 1 ELSE 0 END)`).join(' + ')}) * 10` +
  ` + (CASE WHEN era = '${POST_SEAD4}' THEN 5 ELSE 0 END)` +
  ` - abs((CASE WHEN guideline_codes IS NULL OR guideline_codes = '' THEN 0 ELSE (length(guideline_codes) + 1) / 2 END) - ${n})`;

const ID_SPACE = 24; // characters allowed per decision id and its comma; the longest id has 14
const MAX_BINDS = 90; // D1 allows 100 bound parameters a statement
const marks = (n) => Array.from({ length: n }, (_, i) => `?${i + 1}`).join(', ');

export const STATEMENTS = {
  meta: 'SELECT key, value FROM meta',
  counts: `SELECT count(*) AS total, sum(CASE WHEN outcome IN (${OUTCOME_LIST}) THEN 1 ELSE 0 END) AS parsed FROM decisions`,
  caseIds: 'SELECT DISTINCT case_id FROM decisions',
  /**
   * One pass over a shard's decisions: for each outcome, how many decisions
   * matched at all (before exclusions) and the ids of the top ones in rank
   * order, cut to ?n+1 ids, so a guideline with thousands of decisions never
   * ships thousands of rows to the Worker. Ties fall in primary-key order.
   * postOnly adds the era filter. An aggregate, not window functions: D1 also
   * meters every temporary row a window function reads.
   */
  topByGuidelines: (n, postOnly) =>
    `SELECT outcome, count(*) AS n, substr(group_concat(decision_id, ',' ORDER BY score DESC, case_id ASC, decision_id ASC), 1, ?${n + 1} * ${ID_SPACE}) AS ids` +
    ` FROM (SELECT decision_id, case_id, outcome, ${scoreSql(n)} AS score FROM decisions WHERE (${likeClauses(n).join(' OR ')})` +
    ` AND outcome IN (${OUTCOME_LIST})${postOnly ? ` AND era = '${POST_SEAD4}'` : ''}) GROUP BY outcome`,
  byDecisions: (n) => `SELECT ${DECISION_COLUMNS} FROM decisions WHERE decision_id IN (${marks(n)})`,
  byCase: `SELECT ${DECISION_COLUMNS} FROM decisions WHERE case_id = ?1`,
  byDecision: `SELECT ${DECISION_COLUMNS}, first_rowid FROM decisions WHERE decision_id = ?1`,
  /**
   * n passages by rowid. Listed, not a range: D1 binds a JavaScript number as a
   * REAL, FTS5 ignores a REAL range bound, and `rowid BETWEEN` then reads the
   * whole shard.
   */
  passages: (n) =>
    `SELECT rowid AS rid, part, first_page, last_page, body FROM passages WHERE rowid IN (${marks(n)}) ORDER BY rowid`,
};

export function hasShards(env) {
  return SHARDS.every((name) => env && env[name] && typeof env[name].prepare === 'function');
}

async function all(db, sql, binds = []) {
  const stmt = db.prepare(sql);
  const bound = binds.length ? stmt.bind(...binds) : stmt;
  const res = await bound.all();
  return res?.results ?? [];
}

async function eachShard(env, fn) {
  return Promise.all(SHARDS.map((name, i) => fn(env[name], name, i)));
}

export function splitCodes(codes) {
  return String(codes ?? '')
    .split(',')
    .map((c) => c.trim().toUpperCase())
    .filter((c) => /^[A-M]$/.test(c));
}

const LEVELS = { h: 'hearing', a: 'appeal' };

export function describeDecision(row) {
  const level = row.decision_level ?? (row.decision_id?.split('.')[1] ?? '');
  return {
    decision_id: row.decision_id,
    case_no: row.case_id,
    level: row.decision_family ?? LEVELS[String(level)[0]] ?? 'unknown',
    decision_level: row.decision_level ?? null,
    outcome: row.outcome ?? null,
    guidelines: splitCodes(row.guideline_codes),
    era: row.era ?? null,
    decision_date: row.decision_date ?? null,
    source_url: row.source_url ?? null,
    pages: row.pages ?? null,
    parts: row.parts ?? null,
  };
}

/** Each shard's meta table: release ids and row counts. */
export async function shardMeta(env) {
  return eachShard(env, async (db, name) => {
    const meta = Object.fromEntries((await all(db, STATEMENTS.meta)).map((r) => [r.key, r.value]));
    return {
      binding: name,
      release_id: meta.release_id ?? null,
      metadata_release_id: meta.metadata_release_id ?? null,
      decisions: meta.decisions ? Number(meta.decisions) : null,
      passages: meta.passages ? Number(meta.passages) : null,
      built_utc: meta.built_utc ?? null,
    };
  });
}

/** How many different case numbers the shards hold. Reads every decision row. */
export async function uniqueCaseCount(env) {
  const perShard = await eachShard(env, (db) => all(db, STATEMENTS.caseIds));
  const unique = new Set();
  for (const rows of perShard) for (const r of rows) if (r.case_id) unique.add(r.case_id);
  return unique.size;
}

/**
 * The three counts doha_retrieval.py documents: total >= parsed >= unique.
 * Computed from the shards, never hardcoded. Reads every decision row, so only
 * get_release, which reports them, asks for them.
 */
export async function shardCounts(env, uniqueCases) {
  const perShard = await eachShard(env, async (db) => {
    const [c] = await all(db, STATEMENTS.counts);
    return { total: Number(c?.total ?? 0), parsed: Number(c?.parsed ?? 0) };
  });
  return {
    total: perShard.reduce((n, s) => n + s.total, 0),
    parsed: perShard.reduce((n, s) => n + s.parsed, 0),
    unique_cases: uniqueCases,
    invariant:
      'total >= parsed >= unique_cases; the three legitimately differ (unparseable stems are dropped, a case can carry several decisions)',
  };
}

/**
 * Port of doha_retrieval.select(): rank by guideline overlap, post-SEAD 4
 * first, tight matches first, then alternate denied/approved so no caller
 * taking the top N gets a one-sided sample. Exclusions are the document ids
 * the library marks answer_eligible: false.
 */
export async function findDecisions(env, guidelines, { limit = 6, includePreSead4 = false, excluded = new Set() } = {}) {
  const want = [...new Set(guidelines.map((g) => g.toUpperCase()))];
  const binds = want.map((g) => `%,${g},%`);
  const postOnly = !includePreSead4;
  // Each shard returns at most `take` rows per outcome, ranked in SQL in one pass. The
  // margin covers rows the exclusion list removes afterwards; a guideline
  // whose top rows are mostly ineligible can return fewer than `limit`.
  const take = Math.max(24, limit * 4);
  const topSql = STATEMENTS.topByGuidelines(want.length, postOnly);
  const perShard = await eachShard(env, async (db) => {
    const groups = await all(db, topSql, [...binds, take]);
    const ids = groups.flatMap((g) => String(g.ids ?? '').split(',').slice(0, take));
    const byId = new Map();
    for (let i = 0; i < ids.length; i += MAX_BINDS) {
      const slice = ids.slice(i, i + MAX_BINDS);
      for (const r of await all(db, STATEMENTS.byDecisions(slice.length), slice)) byId.set(r.decision_id, r);
    }
    return { matched: groups.reduce((n, g) => n + Number(g.n), 0), rows: ids.map((id) => byId.get(id)).filter(Boolean) };
  });
  const matched = perShard.reduce((n, s) => n + s.matched, 0);
  const rows = perShard.flatMap((s) => s.rows);

  // Re-rank in JS with the same score so the merge across shards is stable.
  const wantSet = new Set(want);
  const scored = [];
  for (const r of rows) {
    const codes = splitCodes(r.guideline_codes);
    if (!PARSED_OUTCOMES.includes(r.outcome)) continue;
    if (excluded.has(r.document_id) && !(includePreSead4 && r.era === PRE_SEAD4)) continue;
    const overlap = codes.filter((c) => wantSet.has(c)).length;
    if (!overlap) continue;
    if (r.era !== POST_SEAD4 && !includePreSead4) continue;
    const score = overlap * 10 + (r.era === POST_SEAD4 ? 5 : 0) - Math.abs(codes.length - want.length);
    scored.push({ score, row: r });
  }
  scored.sort((a, b) => b.score - a.score || String(a.row.case_id).localeCompare(String(b.row.case_id)));

  const denied = scored.filter((s) => s.row.outcome === 'denied').map((s) => s.row);
  const approved = scored.filter((s) => s.row.outcome === 'approved').map((s) => s.row);
  const other = scored.filter((s) => !['denied', 'approved'].includes(s.row.outcome)).map((s) => s.row);
  const out = [];
  while (out.length < limit && (denied.length || approved.length)) {
    if (denied.length) out.push(denied.shift());
    if (out.length < limit && approved.length) out.push(approved.shift());
  }
  if (out.length < limit) out.push(...other.slice(0, limit - out.length));
  return {
    matched_before_exclusions: matched,
    cases: out.slice(0, limit).map(describeDecision),
  };
}

/** Every decision filed under a case number, across the shards. */
export async function verifyCase(env, caseNumber) {
  const rows = (await eachShard(env, (db) => all(db, STATEMENTS.byCase, [caseNumber]))).flat();
  rows.sort((a, b) => String(a.decision_id).localeCompare(String(b.decision_id)));
  return rows.map(describeDecision);
}

/**
 * Passages for one decision, by part range (1-based, inclusive), capped at
 * MAX_TEXT_PARTS. Looked up by rowid, one lookup per part.
 */
export async function decisionText(env, decisionId, partFrom, partTo) {
  const located = await eachShard(env, async (db, name) => {
    const rows = await all(db, STATEMENTS.byDecision, [decisionId]);
    return rows.length ? { db, name, row: rows[0] } : null;
  });
  const hit = located.find(Boolean);
  if (!hit) return null;
  const parts = Number(hit.row.parts ?? 0);
  const from = Math.max(1, partFrom);
  const to = Math.min(parts, partTo, from + MAX_TEXT_PARTS - 1);
  let passages = [];
  if (parts > 0 && from <= to) {
    const first = Number(hit.row.first_rowid) + from - 1;
    const rowids = Array.from({ length: to - from + 1 }, (_, i) => first + i);
    passages = (await all(hit.db, STATEMENTS.passages(rowids.length), rowids)).filter((p) => p.part >= from && p.part <= to);
  }
  return {
    decision: describeDecision(hit.row),
    shard: hit.name,
    parts_total: parts,
    part_from: from,
    part_to: parts > 0 ? to : 0,
    passages: passages.map((p) => ({
      part: p.part,
      first_page: p.first_page,
      last_page: p.last_page,
      text: String(p.body ?? ''),
    })),
  };
}
