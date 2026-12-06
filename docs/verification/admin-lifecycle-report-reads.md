# T20 / C2 / T21 verification

This batch follows reviewed publication PR #87, merged as `c9da3ce`. On December 1, 2026 the user explicitly requested the next three tasks in parallel: [T20 #23](https://github.com/abobwhite/f3-yeti-man/issues/23), [C2 #24](https://github.com/abobwhite/f3-yeti-man/issues/24), and [T21 #25](https://github.com/abobwhite/f3-yeti-man/issues/25). They are developed together; reporting acceptance depends on the admin checkpoint evidence below. Reviewed local seed PR #90 was subsequently merged as `4d27aca`; this branch integrates that support and verifies the combined seeded flow.

## Automated acceptance evidence

- `tests/integration/workspace-foundation/admin-checkpoint.test.ts`: two independently configured tenants, incomplete setup isolation, arbitrary local public AO names and precise independent schedules, independent scoring tables, reply toggle OFF, cancelled admin/season edits, private admin controls, ordinary-member denial, and manual capture without cross-tenant writes.
- `tests/integration/entry-capture/http-smoke.test.ts`: actual signed HTTP requests through Bolt, isolated OAuth and fake Slack, wizard Save, private manual Save/Modify/Cancel, admin designation Save, season lock/unlock, scoring proposal Cancel, separate review and activation, durable completion, generation-aware update of the existing summary, immutable entry facts, and a fresh report from the published scores. Queue-and-clear acknowledgement ordering is asserted.
- `tests/integration/entry-ledger/scoring-admin-flow.test.ts`: durable activation and explicit locked-season catch-up through the same staged/publication coordinator. Existing crash, publication, tenant, archived-history, uniqueness, lock and rollback suites remain required.
- `tests/integration/reporting/consistent-reads.test.ts` and `tests/unit/reporting/rules.test.ts`: season defaults and explicit selectors, current published scores, active attendance versus archives, zero-point history, actor/tenant-bound pagination and expiry, stable identity with renamed/duplicate labels, and pending/current snapshot validation.
- `tests/integration/entry-capture/seeded-scoring-http.test.ts`: signed HTTP capture against a real MongoDB seeded two-AO configuration; pending scoring fences preserve private draft values, Home resumes interrupted activation, publication refreshes the existing summary, fresh-policy review permits the retained correction, and old report receipts expire. A second preview queued during activation cannot leave an obsolete Home notice after publication.
- `tests/unit/entry-ledger/scoring-preview-notices.test.ts` and `tests/integration/entry-ledger/scoring-preview-jobs.test.ts`: cancelled, expired and superseded preview receipts are hidden, including stale worker replays; a fresh proposal remains visible. The HTTP smoke test also verifies that Cancel refreshes Home.
- Scoring/capture unit cases cover status/progress rendering, bounded pagination, retries, input preservation during fences and explicit fresh-policy review. New modal blocks are checked against Slack's token-free validation API; this is layout validation, not a live activation.

The final combined full check passed 180 unit / 111 integration tests with 99.25% line / 92.30% branch coverage. The separate Docker gate passed all 111 integration tests with idle sleep inhibited. Its first run was interrupted by documented host sleep, producing a Mongo monitor timeout and expired admin deadlines; the unchanged rerun passed. Final logs and the checked source hash are recorded in `PROGRESS.md`. Required tests use disposable UUID databases on a local replica set and fake Slack; they do not target the live installation. Verbose logs remain in temporary storage.

## Live sandbox observations and remaining evidence

On December 1, 2026, the existing sandbox was seeded through the normal development startup hook using the ignored `.dev-seed.json` profile. The existing memory database, OAuth installation and tunnel were preserved. The profile uses General on #general (Monday 05:15, Wednesday 05:30) and Random on #random (Tuesday 05:30, Thursday 06:30, Friday 05:15), America/Chicago, standard six scoring bands, replies OFF and the open winter season. Only `DEV_SEED_FILE=.dev-seed.json` was added to the ignored local `.env`.

Native Slack, as the workspace owner, verified:

- Confirmed setup and inherited admin controls; both AO schedules and configuration wizard Cancel.
- Scoring proposal review and Cancel; Home progress and explicit resume controls.
- Private `/yeti log` from Random with Tuesday's 05:30 default, followed by Cancel. From the unconfigured #watercooler channel, both AOs were selectable; selecting General on Tuesday had no unique schedule default. That form was also cancelled.
- Reviewed application of the unchanged standard table to the empty open season, explicit lock, regional policy activation excluding the locked season, then reviewed unlock and catch-up. Progress displayed completion.

A read-only database check confirmed configuration/policy revision 4, the season open with its published policy matching the region, three completed scoring operations including one unlock catch-up, and no remaining scoring or season fences. There is one installation, one configuration, one season, four configuration revisions, three immutable scoring policies, three season audits and two scoring publications. **Entries, entry revisions and `messageOutbox` records are all zero.** Two configuration drafts, two entry drafts and one scoring preview were cancelled; `/health/live` returned 200. No public messages were created.

This run exposed obsolete Home preview notices after Cancel or publication. The fix is covered by unit, real-MongoDB and signed HTTP tests above. Core native checks preceded that notice fix; a later native visual recheck was unavailable because Slack's window could not be located. Do not claim the notice fix was visually reverified.

Live credited-entry Save/Modify, public-summary delivery and two-region UI smoke were not performed. Their isolated automated counterparts passed, but C2's remaining live milestone is not complete. Historical November 30 evidence in [admin-configuration.md](admin-configuration.md) remains evidence for that earlier implementation. Keep the live installation, credentials and tunnel intact; complete the remaining authorized live cases before calling C2 fully verified or using it as authorization for dependent leaderboard delivery.

## Engineering defaults and boundaries

- Any valid local public AO channel name is supported. Channel IDs survive renames; only region timezone freezes after saved history.
- Current Slack workspace owners/admins inherit app administration. Independent explicit app admins remain supported; Slack app policy now authorizes member/app-manager installs/reinstalls (December 4 override; see slack-admin-access.md). Role evidence refreshes outside each transaction attempt; three attempts / ten seconds and five explicit error resumes remain bounded.
- Policy previews retain the existing 10,000-entry bound. Reporting reads at most 10,000 active entries and 500 configured seasons, fails closed on excess, and resolves published projections in bounded batches from one committed snapshot.
- Report pages default to 20 rows, preserve competition ties, and use opaque actor/tenant/season/query-bound cursors. Disposable snapshot lifetime is 15 minutes, aligned to the ledger read receipt; expiration requires refresh and review. Snapshot storage is never authoritative competition data.
- Locked seasons keep their recorded policy/generation. Only an explicit reviewed unlock starts catch-up. Public summaries reload the latest committed generation through the existing outbox.
- T21 provides read/snapshot services; the `/yeti leaderboard` UI, Share commit/outbox coordination, archive controls and scheduled delivery belong to later tasks. A read validation receipt alone does not authorize a future Share write.
- Remaining launch prerequisites retain their existing status: trusted F3 source identity before ingestion, hosting/secrets/operational contacts and an isolated restore drill. Accepted defaults are not reopened product questions.
