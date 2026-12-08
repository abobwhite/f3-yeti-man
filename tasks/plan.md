# Consolidated implementation plan

December 8, 2026 user direction: prioritize automatic capture, combine substantially more functionality per PR and condense the active backlog. GitHub Issues remains status authority. Old task numbers/spec IDs are historical traceability, not independent approval gates or the current execution graph.

| Order | Functional batch | Scope |
|---|---|---|
| 1 | [#109 Automatic Nation capture](https://github.com/abobwhite/f3-yeti-man/issues/109) | Trusted source/fixtures, parsing, durable inbox, exact local identities, official matching, automatic create/sync, local/downrange intake, manual/archive reconciliation, thread results and complete ingestion verification. |
| 2 | [#107 Manual Nation editing/linking](https://github.com/abobwhite/f3-yeti-man/issues/107) | Safe Nation-first corrections, region/AO/event search, explicit manual adoption, immutable snapshots and crash/conflict recovery. |
| 3 | [#26 Manual reports and Share](https://github.com/abobwhite/f3-yeti-man/issues/26) | Points/AO/personal/cold reports, consistent reads, private UI, explicit reviewed Share, help and report checkpoint. Does not block #109. |
| 4 | [#37 Entry administration](https://github.com/abobwhite/f3-yeti-man/issues/37) | Archive/restore, private complete entry browsing/correction and non-scheduled administration acceptance. |
| 5 | [#53 Scheduled reports](https://github.com/abobwhite/f3-yeti-man/issues/53) | Definitions/UI, recurrence, leases/catch-up, snapshot composition, authorized delivery and history/recovery. |
| Release | [#81 Operations/recovery](https://github.com/abobwhite/f3-yeti-man/issues/81) | Health, checked image/CI/promotion, retention, credentials, backups/restore and live release evidence. |

## Execution rules

- Deliver complete functional outcomes, not storage-only/UI-only/microtask PRs. Combine dependent issues inside one batch; no intervening review is needed for its internal steps. Keep pure rules, module providers and persistence boundaries rather than expanding a monolith.
- Preserve all behavioral, tenant, setup, source-identity, duplicate, archive, lock, score-publication and audit acceptance. Consolidated historical issues are closed as superseded, not as false implementation completion. Parent issues retain their original criteria/history and own completion evidence.
- PR #108 (weather/snapshots) and PR #112 (optional downrange setting) are merged foundations. Their remaining live weather/source evidence transfers to #109. #111 settings implementation is merged; source listening/search/attachment is not implied.
- Automatic capture no longer waits for the old C3/reporting checkpoint. Real identity/timezone/write/concurrency contracts remain genuine prerequisites; do not invent upstream support or silently skip them.
- Use the existing Node/TypeScript/official MongoDB/Zod toolchain, targeted unit/integration iteration and one final `npm run check` per code batch. Keep logs private and do not weaken coverage/invariants.
- Primary testing remains `f3slackapptesters.slack.com` and Nation staging. Preserve its data, credentials, memory DB/service and tunnel. No implicit public test messages, production probes or resets.
- Commit/push passing batches and open draft PRs. Wait for user review before merge or beginning a dependent next batch. [PROGRESS.md](../PROGRESS.md) is the current handoff; [spec task index](../docs/spec/implementation-tasks.md) retains historical requirement mapping.

## Current automatic-capture batch

Follow [F3API-08–15](../docs/spec/f3-nation-integration.md#nation-authoritative-weather-and-yeti-scoring-snapshots) and the ingestion module contract. Build source normalization/trust and durable replay/order handling, exact Nation-to-local identity resolution, a system-authorized transactional ledger command, outbox thread summaries and bounded linked-open-event refresh together. Test end-to-end via signed Slack HTTP and real MongoDB. Missing/unavailable weather or ambiguous/unsupported foreign event identity/timezone stays explicit review/manual completion, not phantom credit. Native/live captured-weather claims require actual evidence.
