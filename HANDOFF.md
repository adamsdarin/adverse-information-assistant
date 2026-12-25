# HANDOFF — adverse-information-assistant

Last updated: 2026-11-12 by Claude

## Current State
Live: the Worker `adverse-information-assistant` at `https://fsotools.ai/adverse/mcp`; the newest deploy is in the Log.
The readiness guide, court and record links, deploy history and hosted design notes (October 30 to November 12) are in HANDOFF-archive.md, "Moved 2026-12-24".
Still open there: state links other than the ones fixed on November 12 are agency front doors, every state entry stays
`verified: false`, and design decisions D2 and D5 stand at their defaults.

September 18: Conductor steps 3-6b trimmed from 174 to 79 lines (471 to 376 overall).
They restated rules the requirements advisor, classifier, gap analyst, interviewer
and thread detector already own; the conductor now keeps orchestration, the two
order-changing checklists and the progress line. Interviewer left whole: its rules
are needed at question time. 464 tests pass. All prior Codex work committed.

September 16: shared release integrity now verifies hashes for newly published
DOHA stores. Standalone rebuilt cases and directive sections are compatible;
explicitly ineligible cases are excluded from default precedent selection.

Canonical disclosure assistant; deterministic scripts remain the delivery gates. Pre-existing uncommitted directive lookup/DOHA count fixes and deletion of the consumer-side splitter were preserved. Directive splitting is owned by the Archivist. Added the canonical shared release contract to CLI retrieval/quotation preflight and separate readiness capabilities. Interviews can continue without approved evidence; quotations and case retrieval cannot.

Live Git state: run `python ../workspace_health.py status` from this repository.
Branch, commit, dirty files and last-fetched upstream comparison are generated,
not copied into this document. See `HANDOFF-archive.md` for prior decisions.

## Next
0. Done 2026-11-12 (PR 11, redeployed as version 985c6565): the November 9
   readiness, retrieval, state-directory and Worker work is on `main` and
   live. Still open: the maintainer verifies the restatements against the
   live pages (`document_lookup.py --check-links`) before any
   `maintainer_verified` flip. The saved DCSA guide and its annotated
   companion (a PDF and a Word copy of each) live outside the repo, in the
   owner's Documents folder since 2026-11-12 (both PDFs re-hashed after the
   move and still matching); the PDF hashes are in
   `_ADJUDICATIVE_READINESS.yaml` under `saved_copy`.
1. Done 2026-11-03 (PR 6, redeployed as version 8f9a759b): MCP tool annotations.
   D2's default keeps the reporting tables unlinked until they are verified.
2. Hand the release-sync agent (`mcp-release-sync`) the deploy contract: the
   command, exit codes 0/2/3, and that `--doha-shards` needs `name=id` pairs or a
   logged-in `wrangler d1 list` to resolve database ids.
3. When the Archivist publishes a 32 CFR Part 117 section split, rebuild: the
   builder picks it up from a `manifest.json` under the CFR folder and
   `get_cfr_section` starts serving §117.8 with no code change.
4. When the decision shards carry `answer_eligible`, drop `doha-exclusions.json`
   (D7).

## Open Questions
No new decision needed for the authorized implementation. Prior source-acquisition
and migration questions remain scoped separately as noted above.

## Log
2026-12-24 Claude — D1 read cost, branch `claude/d1-read-cost` (local commit, not pushed, not deployed). (1) The decision counts, which read every row, run only for the tools that report them: both for `get_release`, the unique-case count for `verify_case`, none for `find_decisions` and `get_decision_text` (64,439 rows per new isolate, now 21). (2) `find_decisions` is one grouped scan per shard plus a key lookup of the top rows, instead of four scans (average 133,481 rows, now 41,832); an aggregate and not window functions because D1 also meters a window function's temporary rows. (3) `get_decision_text` lists part rowids: D1 binds a JavaScript number as a REAL and FTS5 ignores a REAL range bound, so `rowid BETWEEN ?1 AND ?2` read the whole shard. Results identical over 117 guideline combinations and 28 decisions on local copies of the live shards; `tests/mcp/d1.test.mjs` keeps the old statements as the reference.
2026-12-24 Claude — `hosted_release.py --deploy` now looks at the live `get_release` up to 9 times, 15 seconds apart, before calling a mismatch (`confirm_live_release`). It looked once before, and on 2026-12-24 a good deploy (Worker version `043f0379`) was reported as a mismatch because Cloudflare was still answering from the previous version, which put the daily release sync on hold. A failed read now counts as a look; a Worker that never reports the new ids still exits 3. Branch `claude/deploy-check-retry`; the owner names the merge. No Worker change, so nothing to deploy.
2026-12-06 Claude — PR 1 (skill standards) brought up to date with `main` at the owner's word ("Approve all", open-PR triage); only this file conflicted: `main`'s header and log kept, this branch's 2026-10-05 entry placed by date.
2026-12-06 Claude — At the owner's word ("Yes, merge #9", then "Yes, deploy it"): PR 9 merged as `f9ad3f9` (CI green on Windows and Ubuntu), then `hosted_release.py --deploy` from `main` at `f9ad3f9` as Worker version `9615418e-0f90-4273-9118-350381330fee` (before: `41bc17fb`). PR 15's fixes and PR 9's batch cap are both live. Live checks: `get_release` reports commit `f9ad3f9` with the `counts` and `batch` lines; a batch of 4 tool calls is answered and a batch of 5 is refused (-32600); 17 tools; `constructor` refused as a tool.
2026-12-06 Claude — Brought up to date with `main` again after PR 15 merged (owner: "Yes, merge #15"). `RATE_LIMIT` in `mcp/server.js` keeps both new lines: this branch's `batch` cap and PR 15's per-message `counts`. PR 15's first AD-1 test sent 20 searches in one batch, which this branch's cap of 4 tool calls refuses, so it now sends 4 searches and 16 pings: it still checks that a full batch costs 20 units, and still fails on the Worker before the fix. 519 checks and 40 MCP tests pass. Not merged, not deployed: the owner names both.
2026-12-06 Claude — At the owner's word ("Yes, do Adverse", then "Yes, push without it"): deployed from `928e007` with `hosted_release.py --deploy` as Worker version `41bc17fb-178c-4f90-8060-4c59f968398f` (before: `f9debedb`; an interim deploy the same day, `362127c1`, came from a commit that was never pushed and is replaced). Library voi-20261130-v1, the same DOHA shards. AD-1 and AD-2 are live: the limit counts each JSON-RPC message, and `MCP_LIMIT` uses its own namespace. Live checks: `get_release` reports commit `928e007` and the new `counts` line, 17 tools, a two-message batch answered, `constructor` refused as a tool. 519 checks and 38 MCP tests pass. The full review covers every public fsotools.ai Worker, so it stays out of this public repository; the Question Bot's private repository holds it. Merge this branch before the release sync next redeploys from `main`, or that deploy would drop the fixes.
2026-12-06 Claude — `claude/repo-hygiene` (PR 9) brought up to date with `main` at the owner's request ("bring them up to date"); only this log conflicted. Tests rerun after the merge. Not merged, not deployed: the owner names both.
2026-11-12 Claude (fork f01dd4a3) — Added direct record-request links
beside the agency front doors, and county directories and county-first notes
for courts, at the owner's direction. Decisions: keep the front door as the
stable fallback and add `direct_url` rather than replace `url`; take only
pages that were opened in a browser, never an unopened PDF; say where the
county is the place to start. Verified flags untouched.
2026-11-12 Claude (fork f01dd4a3) — Replaced ten dead `statewide_portal`
addresses in the court recognition aid with direct working ones and added a
county-first note for Illinois. Decision: fix the corpus as well as the
published PDF, because the corpus is the source both the Worker and any
future companion are built from. Verified flags untouched.
2026-11-12 Claude — Security review of the public fsotools.ai Workers (branch `claude/mcp-security-fixes`, not merged, not deployed). Fixed in `mcp/`: the rate limit now counts each message of a batch (AD-1); MCP_LIMIT moved from namespace 4203 (shared with the Question Bot Worker, so the two consumed each other's allowance) to 4206 (AD-2). 4 new tests; MCP suite 38 pass; run_tests.py 519/0 with PYTHONUTF8=1. Open for the owner: shard indexes for verify_case/find_decisions at the next shard rebuild (AD-3).

Older entries: HANDOFF-archive.md, "Moved 2026-12-24".
