# T20 / C2 / T21 verification

This batch follows reviewed publication PR #87, merged as `c9da3ce`. On December 1, 2026 the user explicitly requested the next three tasks in parallel: [T20 #23](https://github.com/abobwhite/f3-yeti-man/issues/23), [C2 #24](https://github.com/abobwhite/f3-yeti-man/issues/24), and [T21 #25](https://github.com/abobwhite/f3-yeti-man/issues/25). They are developed together; reporting acceptance depends on the admin checkpoint evidence below.

## Automated acceptance evidence

- `tests/integration/workspace-foundation/admin-checkpoint.test.ts`: two independently configured tenants, incomplete setup isolation, arbitrary local public AO names and precise independent schedules, independent scoring tables, reply toggle OFF, cancelled admin/season edits, private admin controls, ordinary-member denial, and manual capture without cross-tenant writes.
- `tests/integration/entry-capture/http-smoke.test.ts`: actual signed HTTP requests through Bolt, isolated OAuth and fake Slack, wizard Save, private manual Save/Modify/Cancel, admin designation Save, season lock/unlock, scoring proposal Cancel, separate review and activation, durable completion, generation-aware update of the existing summary, immutable entry facts, and a fresh report from the published scores. Queue-and-clear acknowledgement ordering is asserted.
- `tests/integration/entry-ledger/scoring-admin-flow.test.ts`: durable activation and explicit locked-season catch-up through the same staged/publication coordinator. Existing crash, publication, tenant, archived-history, uniqueness, lock and rollback suites remain required.
- `tests/integration/reporting/consistent-reads.test.ts` and `tests/unit/reporting/rules.test.ts`: season defaults and explicit selectors, current published scores, active attendance versus archives, zero-point history, actor/tenant-bound pagination and expiry, stable identity with renamed/duplicate labels, and pending/current snapshot validation.
- Scoring/capture unit cases cover status/progress rendering, bounded pagination, retries, input preservation during fences and explicit fresh-policy review. New modal blocks are checked against Slack's token-free validation API; this is layout validation, not a live activation.

Full `TEST_DB_MODE=docker npm run check` passed: 171 unit / 105 integration tests, 99.18% line / 92.08% branch coverage. The separate `COMPOSE_PROJECT_NAME=yeti-admin-report-verification npm run test:integration:docker` passed all 105 integration tests. Logs: `/tmp/yeti-admin-report-check.log` and `/tmp/yeti-admin-report-docker.log`. The checked source revision/hash is recorded in `PROGRESS.md`. Verbose logs remain in temporary storage. Required tests use disposable UUID databases on a local replica set and fake Slack; they do not target the live installation.

## Live sandbox observations and remaining evidence

Native Slack inspection on December 1, 2026, as workspace owner `abobwhite`, showed inherited admin controls and the new **Scoring update status** button. Opening it displayed: “No scoring update is available. Open the latest scoring preview to review and confirm a policy change.” The modal closed normally. No competition mutation, policy proposal, configuration change or public message was made.

The current sandbox Home reports incomplete setup, with **zero configured seasons** and missing region/timezone, AOs, scoring bands, reply review and competition dates. Consequently this run cannot claim configured live admin/capture progress, catch-up or two-region UI smoke evidence. Historical November 30 evidence in [admin-configuration.md](admin-configuration.md) remains historical evidence for the earlier implementation, not proof of this batch. Complete the configured live cases before marking C2 fully verified; keep the live installation, credentials and tunnel intact.

## Engineering defaults and boundaries

- Any valid local public AO channel name is supported. Channel IDs survive renames; only region timezone freezes after saved history.
- Current Slack workspace owners/admins inherit app administration. Independent explicit app admins remain supported; only workspace owners/admins install/reinstall. Role evidence refreshes outside each transaction attempt; three attempts / ten seconds and five explicit error resumes remain bounded.
- Policy previews retain the existing 10,000-entry bound. Reporting reads at most 10,000 active entries and 500 configured seasons, fails closed on excess, and resolves published projections in bounded batches from one committed snapshot.
- Report pages default to 20 rows, preserve competition ties, and use opaque actor/tenant/season/query-bound cursors. Disposable snapshot lifetime is 15 minutes, aligned to the ledger read receipt; expiration requires refresh and review. Snapshot storage is never authoritative competition data.
- Locked seasons keep their recorded policy/generation. Only an explicit reviewed unlock starts catch-up. Public summaries reload the latest committed generation through the existing outbox.
- T21 provides read/snapshot services; the `/yeti leaderboard` UI, Share commit/outbox coordination, archive controls and scheduled delivery belong to later tasks. A read validation receipt alone does not authorize a future Share write.
- Remaining launch prerequisites retain their existing status: trusted F3 source identity before ingestion, hosting/secrets/operational contacts and an isolated restore drill. Accepted defaults are not reopened product questions.
