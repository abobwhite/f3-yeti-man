# T15–T18 admin configuration verification

Scope: [T15 #17](https://github.com/abobwhite/f3-yeti-man/issues/17), [T16 #18](https://github.com/abobwhite/f3-yeti-man/issues/18), [T17 #19](https://github.com/abobwhite/f3-yeti-man/issues/19), [T18 #20](https://github.com/abobwhite/f3-yeti-man/issues/20).

## Implementation boundaries

- Region, AO, schedules, source identity and reply settings use the existing validated wizard with Save/Cancel and transactional configuration revisions. Dedicated Home panels add designated admins, season lock/unlock previews and scoring impact proposals through composition; foundation does not import ledger implementations.
- The user confirmed the current specification on November 30, 2026: local public AO channels need no `ao-` prefix or rename warning, channel IDs preserve identity, and only timezone is frozen after entries exist. Region display names remain editable. These decisions supersede the older conflicting text in #17/#18.
- Admin-list changes use actor-bound expiring drafts, their own expected revision, active local human verification for every retained/proposed admin, a unique audited revision and the shared commit-time authorization fence.
- Automatic dispatch provides a non-retrying boundary which revalidates the configuration and holds its write fence through synchronous request initiation. OFF suppresses future and queued initiation. Already initiated remote requests can arrive after OFF commits; no remote recall is claimed. T30 must use this boundary when automatic ingestion is implemented.
- AO schedules support arbitrary valid `HH:mm`, independent weekdays and multiple daily times; no unique candidate requires explicit capture time. Existing history, stable IDs, channel reservations and last-active-AO protection remain enforced.
- Season previews bind actor, tenant, season version/mutation fence, configuration revision and ten-minute expiry. Cancel makes confirmation unusable. Explicit confirmation/reason is required. Outdated-policy unlock fails closed until T20 registers its reviewed transactional catch-up hook.
- Scoring proposals retain immutable proposed revisions separately from applied policies. A snapshot includes all retained open-season entries, archived score impacts, active PAX/AO totals/ranks/days/patch impacts and locked-season exclusions. Every impact row is reachable through private pagination. Configuration/season/fact changes, expiry and role revocation invalidate review. Keep proposal does not activate a policy or recalculate entries; T19/T20 own application.
- Snapshot work fails closed above 10,000 retained entries in open seasons. Locked history is counted separately and does not consume that limit. There is no partial preview or activation when the bound is exceeded. Larger open histories need a chunked preview implementation before policy changes are supported at that scale.

## Automated evidence

- Workspace-foundation module: exit 0, 89 tests at the AO slice (`/tmp/t16-foundation-module.log`); later admin/dispatch tests verified separately and included in the final batch gate.
- Entry-capture module: exit 0, 65 tests (`/tmp/t16-capture-module.log`).
- Entry-ledger module: exit 0, 44 tests (`/tmp/yeti-entry-ledger-module.log`); final batch includes the subsequently added cross-tenant/capacity case.
- Focused real MongoDB replica-set tests exercise two admin sessions, local-member rejection, revocation, cancellation, independent ON/OFF tenants, dispatch/config serialization, AO history and defaults, season preview races and scoring snapshot staleness. All databases are disposable test targets; the live sandbox installation/database/tunnel was preserved.
- An inverted archived-entry exclusion failed the scoring unit suite as expected; source was restored before the final gate (`/tmp/yeti-scoring-mutation.log`).
- Token-free Slack schema validation accepted the precise-time AO form, scoring proposal and paginated scoring impact views. Dedicated renderer/runtime tests also enforce unique action IDs and acknowledgement before database work. Schema validation is not a live UI interaction.
- Final full batch gate and checked source revision are recorded in `PROGRESS.md`. Logs remain outside tracked files.

## Live sandbox evidence

All eleven cases in [redacted live evidence](admin-configuration-live.json) passed through genuine Slack UI sessions and fixed read-only aggregate verification on November 30, 2026. Admin Save/Cancel, non-admin Home denial, exact-minute AO draft/Cancel, explicit season lock/unlock with a genuine second-actor locked Modify denial, scoring gap correction, preview Cancel and Keep proposal were observed directly.

The first admin Save exposed a real deferred-acknowledgement ordering defect: the database saved, but Slack's final status was overwritten by the loading ack. The batch fixes this in all three new submission flows with atomic durable queueing, `response_action: clear`, worker idempotence and Home outcomes. Actual signed HTTP tests exercise Bolt with `processBeforeResponse: true`; they assert the clear response and eventual outcomes rather than mocking acknowledgement ordering.

Final readback retained configuration revision 3, applied scoring revision 1, the original 05:30 AO schedule, the two existing entries at versions 8/1 and 4/2 points, and zero locked seasons after restoration. Two admin audits retained the same sole admin; the season lock/unlock requests saved; one scoring preview was cancelled and one reviewed. No new public summaries or entry mutations were made.

This does not claim a fresh standalone `npm run test:slack` invocation. Automated isolated fixtures cover negative races, role revocation, archives/locked exclusions and large pagination. Keep the issues open for user PR review; do not merge or begin dependent issues before approval.
