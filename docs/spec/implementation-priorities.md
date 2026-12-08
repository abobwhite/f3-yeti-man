# Implementation priorities — consolidated V1 batches

Status: user direction confirmed December 8, 2026. Automatic capture takes priority over unfinished reporting. Deliver substantially more functionality per PR; the former task count, five-file limit and per-microtask review checkpoints no longer determine delivery boundaries. GitHub Issues holds current status; the [implementation plan](../../tasks/plan.md) records the batch order.

| Order | Consolidated issue | Complete functional outcome |
|---|---|---|
| 1 | [#109 Automatic Nation capture](https://github.com/abobwhite/f3-yeti-man/issues/109) | Trusted Backblast intake, durable deduplication/order handling, official event and local identity resolution, automatic entry creation, unlocked-season synchronization, verified downrange intake, reconciliation and thread results. |
| 2 | [#107 Manual Nation editing/linking](https://github.com/abobwhite/f3-yeti-man/issues/107) | Verified Nation-first temperature corrections, official region/AO/event search, explicit attachment/adoption, immutable snapshots and conflict/crash recovery. |
| 3 | [#26 Manual reports and Share](https://github.com/abobwhite/f3-yeti-man/issues/26) | Private points, AO, personal and cold-entry reports, consistent snapshots and deliberate sharing. |
| 4 | [#37 Entry administration](https://github.com/abobwhite/f3-yeti-man/issues/37) | Audited archive/restore, complete private entry browsing/correction and frozen history inspection. |
| 5 | [#53 Scheduled reports](https://github.com/abobwhite/f3-yeti-man/issues/53) | Admin definitions, recurrence, leases/catch-up, consistent composition, authorized delivery and recovery. |
| Release | [#81 Operations/recovery](https://github.com/abobwhite/f3-yeti-man/issues/81) | Checked image/promotion, health, retention, credential removal, backup/restore and remaining release acceptance. |

## Batch and prerequisite rules

Combine dependent storage, commands, UI and verification in the same functional PR. Internal implementation steps do not require separate review. Keep module/provider boundaries, pure domain rules and meaningful tests; batch size does not relax correctness. Commit/push passing functional batches and open draft PRs; wait for user review before merging or beginning a dependent batch.

The merged manual capture, admin settings, snapshot/read adapter and optional downrange channel work are the baseline. Automatic capture no longer waits for the former C3 manual-leaderboard checkpoint. Actual upstream source, identity, timezone and safe weather-write contracts remain prerequisites where used; unavailable contracts must produce explicit review rather than invented credit or local overrides. Weather writes are #107 and do not block read-backed #109.

No ordering change waives tenant isolation, confirmed setup, verified attendance, duplicate/archive protection, season locks, scoring-generation consistency, immutable snapshots or audit. Keep the primary staging workspace and its data intact; test posts, paid resources and production deployment require their applicable authorization.

The [historical task index](implementation-tasks.md#historical-task-index) preserves requirement IDs and original checkpoint links. Superseded microissues are closed as not planned with requirements transferred to their consolidated parent; this does not mark unfinished implementation or live acceptance complete. Parent issues own completion evidence. The original six-priority sequence is historical and is superseded by this order.
