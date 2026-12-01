# T19B scoring publication

Issue [#22](https://github.com/abobwhite/f3-yeti-man/issues/22), following merged T19A PR #86 (`c085c63`). Contracts: CONFIG-15/16, LEDGER-04/21, REPORT-13 and COMMON transaction/tenant rules.

## Publication and recovery

`createGenerationPublication().publishNext(context, operationId)` is an admin provider, exported by app composition for T20. It publishes at most one complete season per transaction. It checks the original configuration revision/policy/operation, writes the catalog seal, compares the entire open-season set, checks all captured season versions/mutation fences and verifies already published pointers. Before changing a pointer it validates exact retained-fact/projection/audit counts, identity coverage, fact versions and the full recomputed scoring/audit intent, including archived entries.

Validation reads are bounded by T18's reviewed-preview limit of 10,000 retained entries; bulk projection resolution avoids a query per entry. Publication writes only pointers, seals, operation checkpoints, publication audit and refresh/invalidation intent. It never rewrites all source facts. Larger histories still require the existing capacity-error path and a future larger-preview design; this slice does not remove that limit.

Each season pointer becomes visible with its audit and refresh intent atomically. All affected seasons remain fenced and labeled pending until every open season has published. The final transaction activates the canonical regional policy through foundation, appends its configuration revision, releases season/catalog fences and marks the operation completed. Locked seasons and immutable fact/scoring history are retained. Replays of completed operations return the existing result. Failed publication retains fences and records an error; T19A `resume` selects staging, staged or publishing from the durable checkpoints, with the same operation ID and existing five-retry budget.

The scoring coordinator supplies explicit three-attempt/ten-second limits to foundation’s reviewed authorization boundary. Those bounds include authorization-fence writes and use backoff before retrying; inherited Slack role evidence is refreshed outside each transaction attempt. This does not rely on the installed driver’s deprecated, ineffective `timeoutMS` option. The combined branch retains the shared defaults and role checks introduced by merged PR #88.

## Reader and summary contracts

Entry getters, reference/source lookup, summaries, scoring previews and later recalculation baselines resolve scores through `publishedScoring`, using the same snapshot/session as their facts. A pointer requires an immutable projection matching tenant, entry, season, current fact version, generation and policy; a missing projection fails closed. Seasons without a pointer retain their original recorded scores. New/modified entries after release write projections in the destination season's published generation. Their audit baseline reflects published scores, even when physical cached score fields on the old fact still contain an earlier value.

`entries.readPublishedPage` returns a tenant/actor-bound opaque cursor, `readId`, generation, explicit pending warning and `shareable` flag. Pages share a captured season version, mutation fence and generation; later changes reject continuation with `READ_REFRESH_REQUIRED`. Receipts expire after fifteen minutes and publication deletes affected receipts. A read can race publication and still return its earlier snapshot, so future reporting must retain `readId` on disposable caches/unshared snapshots and call `entries.assertCurrentRead(context, readId)` before treating them as current or sharing. The guard rejects pending, expired or changed receipts. Reporting/cache storage and Share are later tasks; this repository has no reporting cache collections to invalidate directly. This is a read-validation primitive, not an atomic Share command: T21/T23 must coordinate revalidation and Share outbox intent with the publication fence in a shared transaction before wiring a delivery path. Historical shared snapshots remain separate historical artifacts.

Publication enqueues unique per-season refresh manifests transactionally. The summary runtime expands one manifest in batches of 1–500, with cursor and outbox intents committed together. Entry-summary jobs carry desired fact revision and generation as hints, and delivery always reloads current authoritative state. A completion refresh removes pending labels for earlier published seasons. Summary view checkpoints/current-link checks include generation as well as fact version, preventing a same-version policy change from appearing already delivered. Legacy views acquire a generation checkpoint on their next successful delivery.

## Acceptance evidence

`tests/integration/entry-ledger/generation-publication.test.ts` uses isolated real replica sets and verifies:

- Multiple pages before/after publication, stale/expired/other-actor cursors, pending Share denial and invalidation after a fact edit.
- Full rollback on incomplete/wrong-version projection; retained fences/error, same-operation resume and no cached-score fallback after projection loss.
- Concurrent publication versus season creation, reopen and configuration activation; omitted season, configuration revision, mutation-fence and published-pointer changes reject publication.
- Per-season progress remains regionally pending; empty/all-locked catalogs, locked-state preservation, admin revocation/foreign-tenant denial and bounded authorization retries.
- Subsequent Modify/new Save/source lookup and a second scoring migration use published scores/generations; immutable entry facts/revisions stay intact through scoring.
- Published 39/40-point patch changes, positive versus zero-point qualifying days, and archived attendance exclusion.
- Concurrent bounded refresh continuation produces one intent per entry/phase with matching generation/fact-version hints.
- Actual child-worker SIGKILL after transactional writes but before commit, and immediately after commit. Before-commit visibility stays old/pending; post-commit visibility stays new/complete; restart/replay creates exactly one publication and one configuration revision. The test explicitly expires only the killed worker's server session and waits for its transaction cleanup, avoiding the server's default orphan-transaction delay; see [MongoDB killSessions](https://www.mongodb.com/docs/manual/reference/command/killsessions/). Concurrent resumes may hit the explicit retry budget; a later same-operation replay succeeds.

Runtime verification uses Node 26.13.1, MongoDB driver 7.9.1 and real MongoDB 8.0.30 replica sets. Index declarations use `createIndexes` with explicit key/options documents, checked against the installed driver declarations and [MongoDB index guidance](https://www.mongodb.com/docs/drivers/node/current/indexes/).

Pure unit coverage checks publication completeness, exact published resolution, recomputed immutable scoring/audit intent, tenant-bound refresh job transformations and same-fact-version summary refreshes. Existing staging, scoring, duplicate, tenant and lock assertions remain enabled. T20's admin application UI, activation worker and unlock catch-up are not wired here. No live Slack messages or production data were used.

Final verification: `npm run test:module -- entry-ledger` exit 0 (74 tests, `/tmp/yeti-t19b-module-final.log`); `npm run check` exit 0 (156 unit / 86 integration tests; 99.29% lines / 92.05% branches; `/tmp/yeti-t19b-check-final.log`). Checked source/test snapshot SHA-256: `3dc0dfee3a3eae2d78427afb2b431101774444751140408e521c1c1bcb1d96c4`, based on merged `c085c63`. The final HTTP test waits for its scoring-preview worker acknowledgement before closing fake Slack; the focused cleanup check also passed (`/tmp/yeti-t19b-http-cleanup.log`). No thresholds or assertions were relaxed. Only verification/handoff documentation changed after the checked snapshot.

## CI authorization-fence contention regression

PR #87's Linux build exposed rapid exhaustion of the new three-attempt guard in the original concurrent staging/restart test. The installed driver's transient-transaction loop retries immediately; moving the guard ahead of authorization-fence writes counted those rapid conflicts without giving the committing worker time to release its locks.

A real replica-set regression holds the first staging worker's authorization fences for 150 ms while a second worker starts. Before the fix it failed (`/tmp/yeti-t19b-contention-red.log`). With backoff, both workers complete distinct checkpoints, producing exactly four score projections/audit revisions, no durable error and zero explicit operation retries. The original concurrent `Promise.all` assertion remains unchanged.

Bounded admin transactions now pause 500 ms before attempt two and up to one second before attempt three, before their first database write. Delays fit the remaining deadline, which is rechecked after waiting. First attempts remain immediate; the merged foundation policy also supplies bounded defaults for callers omitting explicit limits. The existing three-attempt/ten-second scoring transaction limits and five explicit operation resumes remain unchanged. Pure unit tests cover pacing, caps, clipped waits and exhaustion; the affected staging/publication integration files passed all 17 tests (`/tmp/yeti-t19b-retry-integration.log`).

Contention-fix verification: `npm run check` exit 0, 158 unit / 87 integration tests, 99.29% lines / 92.06% branches (`/tmp/yeti-t19b-retry-check.log`). Checked source/test snapshot SHA-256: `c0ba05b94a43de559986b85ef814c5d181f45bf762e1b304480e314c9f04114b`, based on PR head `4b856f2`. No existing concurrent success assertions, thresholds or retry budgets were relaxed.

## Integration with merged admin policy

After PR #88 merged as `c4854b5`, PR #87 retains main’s reviewed authorization boundary and the publication implementation together. A new real replica-set test runs preview/review/staging/publication as an inherited Slack admin without an explicit designation, rejects publication after role demotion while preserving fences, then completes after renewed authorization. It verifies the publication audit actor, applied scores and unchanged explicit admin list.

Combined validation: 21 focused integration cases passed (`/tmp/yeti-t19b-merge-focused.log`); full `npm run check` in supported Docker mode exit 0, 160 unit / 92 integration tests, 99.13% lines / 92.20% branches (`/tmp/yeti-t19b-merge-check.log`). Checked source/test SHA-256 `5b73a9e5d59ae17048830272e598b2bb77560334a41ccd0de7398bcfed951e0e`, combining publication parent `e8ef8b9` and reviewed main `c4854b5`. Only verification/handoff documentation changed afterward.
