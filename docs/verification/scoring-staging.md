# T19A scoring-generation staging

Scope: [T19A #21](https://github.com/abobwhite/f3-yeti-man/issues/21), following reviewed T18 in merged PR #85 (`3f6b4f3`). Publication belongs to T19B #22 and the admin application workflow to T20 #23.

## Provider contract

`createScoringRecalculations` is composed/exported as `recalculations` in `src/app.ts`. It has no Slack activation handler or automatic worker in this slice:

- `start(context, previewId, reason, operationKey)` requires a current, reviewed, actor-bound preview and current designated-admin authorization. It captures every open season under region/configuration/catalog/season transaction fences. Repeating the same confirmed intent returns the existing operation; conflicting actor/reason/preview reuse is rejected.
- `stageNext(context, operationId, batchSize = 100)` stages one bounded page, accepting 1–500 entries. Scores and immutable proposed audit revisions are inserted together with the cursor/count checkpoint in one transaction. The expected retained count includes archives. A complete checkpoint must exactly match that count.
- `get(context, operationId)` exposes the operation ID, confirming admin/reason, old published and desired policy references, per-season generation IDs/counts/cursors, status and retry count to current local admins.
- `resume(context, operationId)` authorizes an explicit same-operation retry after error, retaining completed checkpoints. At most five explicit retries are allowed; transaction callbacks also have bounded retries. Another current regional admin can continue the operation after role revocation.

`entryScoreGenerations` stores immutable staged projections keyed by tenant/entry/fact-version/generation. Their staging marker records provenance; T19B must determine visibility through the published season generation and current fact version. `scoringRecalculationRevisions` stores immutable old/proposed entry snapshots, original confirming admin/reason, operation and generation. Staging preserves reference, temperature, attendance, archive status, source fact version and creation history. Audit snapshots retain that fact version; scoring history is distinguished by operation/generation. T19B can therefore publish a season pointer and resolve projections against each unchanged current fact version. Its read-adapter work must also resolve the published scoring baseline for subsequent recalculation audits, rather than assuming cached score fields on source fact documents are current. Existing entries, published scores, entry revisions and old policy documents remain unchanged.

Configuration retains the published policy while separately exposing `scoringUpdate` desired-policy/operation/status metadata. Captured seasons and the catalog retain their pending-operation markers even when all batches are staged. Entry/source/archive-style writes use the existing season fence; configuration changes, season creation/date edits/lock/reopen and further activation are blocked while pending. Ordinary reads return the last published values with pending warnings. T19B must publish atomically and refresh/invalidate configuration/draft versions before releasing these fences; this slice never releases them or declares the policy applied.

A failed batch rolls back all its projections, proposed revisions and checkpoint. Error status persists separately when available; every fence remains held even if error recording itself cannot complete. Restarts continue from committed checkpoints. Indexes and constructed/stored documents use official MongoDB-driver repositories and Zod. Transactions execute sequential operations on a shared session, following [MongoDB transaction guidance](https://www.mongodb.com/docs/drivers/node/current/crud/transactions/); new indexes use the installed driver's `createIndexes` overload.

## Verification

- Pure rules test archived-fact preservation, exact checkpoint boundaries, missing/extra/out-of-order rows, retry bounds and explicit pending-error messages.
- A genuine separate Node worker commits two batches, then the test kills it with `SIGKILL`. A new provider resumes the same operation, with concurrent batch calls, and verifies exact projections, unique audit counts, unchanged published entries/policies/generations and untouched locked entries.
- A real unique-key failure on the second staged audit write proves multi-document rollback, unchanged checkpoint, visible error and explicit retry without duplicate effects.
- Concurrent activation races cover actual entry Save, a transactionally fenced archive-style fixture mutation, season creation and reopening. Exactly one reviewed outcome commits. Production archive controls remain T31's scope.
- Additional cases cover empty and fully locked catalogs, cancelled/unreviewed/stale intent protections, current-role revocation, cross-tenant lookup denial, configuration writes and retained publication fences.
- Entry-ledger module gate at the staging slice: exit 0, 61 tests, `/tmp/yeti-t19a-module.log`. An archived-status mutation was detected and reverted before the final gate (`/tmp/yeti-t19a-mutation.log`). Final `npm run check` passed typecheck, lint, build, 152 unit tests, coverage (99.30% lines / 91.78% branches), and 76 integration tests. It includes the final audit/fact-version alignment; checked revision is in `PROGRESS.md`.

All activation/staging and crash tests use disposable local replica-set databases. No live sandbox recalculation was started because this slice intentionally lacks publication. Existing sandbox installation, data, credentials and tunnel are preserved. The reviewed-preview capacity bound of 10,000 retained open-season entries still applies; individual staging transactions are separately bounded.
