# Optional downrange channel — verification

Scope: [#111](https://github.com/abobwhite/f3-yeti-man/issues/111), the first independent configuration slice of [#110](https://github.com/abobwhite/f3-yeti-man/issues/110), after merged PR #108 (`7e9a2d249c538dae440d3354de5445d0b968c6bc`). Contract: [F3API-14](../spec/f3-nation-integration.md#nation-authoritative-weather-and-yeti-scoring-snapshots). This slice does not activate source listening, automatic entries, official-event search/attachment or weather writes.

## Behavior

Initial setup and standalone Integrations use the same optional public-channel picker. Undecided configurations may receive a verified exact-name `#downrange` suggestion in a new draft. Discovery is read-only, bounded to ten channel-list pages and ten actor-membership pages, rejects cursor cycles and never creates/joins a channel. It validates current workspace, public/nonshared/writable/app-invited channel status and actor membership, then rechecks the channel name. Missing/unusable/ambiguous channels or lookup failure leave the optional field empty.

Persisted `downrangeChannelId` is a channel ID or explicit null (disabled). Legacy absence means undecided. Saving null prevents rediscovery; Cancel writes no configuration. Other settings groups and cached forms omitting this field preserve the current decision. Selected channels cannot overlap an AO destination. New/replacement channels receive existing foundation destination checks; unchanged channels receive app-access checks. No new OAuth scopes or installation changes are required.

Discovery runs while the existing loading modal is displayed, before the editor opens. It never adds Slack API calls to view submissions, preserving their acknowledgement timing. Initial setup may reveal a later AO overlap; normal validation requires choosing a separate downrange channel or clearing it.

## Automated evidence

- Tests first failed for missing discovery/clear semantics (`/tmp/yeti-downrange-red.log`). Twenty-eight focused unit/orchestration tests passed: exact matching, paging/limits/cycles, denied/foreign/shared/private/uninvited/renamed channels, malformed responses, absent/null/selected states, old forms and explicit refresh, unrelated group isolation and default/Cancel behavior.
- Real-Mongo tests verify replacement, explicit clear, audit before/after, stale revision and role/tenant guards while retaining entries, entry revisions, seasons and policies. Signed HTTP tests exercise the installed-bot transport and shared modal through default proposal → Cancel, replacement → review → Save, clear → Save, and reopening without rediscovery. Home shows current saved state. A test fixture initially omitted its synthetic entry timezone/offset; the corrected fixture passed without weakening validation (`/tmp/yeti-downrange-integration-fixed.log`).
- Slack's public unauthenticated `blocks.validate` accepted all 14 complete synthetic setup/standalone/review/Home variants (`/tmp/yeti-downrange-validation-final.log`). The native check caught redundant “optional” text; the final label relies on Slack's own optional annotation and was revalidated.
- Full gate passed: typecheck/lint/build, 259 unit / 416 coverage / 157 standalone integration tests, 97.98% lines / 91.69% branches. Checked revision/hash and log are in [PROGRESS.md](../../PROGRESS.md). The initial `/tmp/yeti-downrange-check.log` was intentionally stopped (EXIT 143) to include the native label cleanup in a consistent final gate; it is not passing evidence. No coverage thresholds, timeout settings or tenant/scoring/duplicate/lock assertions were weakened.

## Primary staging evidence — December 8, 2026

In `f3slackapptesters.slack.com`, opened Integrations, inspected the new optional picker and final single optional annotation, then canceled without Save. No verified usable default was found, so the field remained empty. Saved configuration revision and downrange decision stayed unchanged; all 10 entries, 14 entry revisions and season documents matched the private precheck. Read-only postflight: `/tmp/yeti-downrange-staging-final.log`. No channel/message, entry, weather or configuration mutation was used as a live test; only private drafts/Home renders were exercised. Existing service, credentials, memory DB and tunnel remain intact.

Home initially showed the existing directory-unavailable status. A bounded read-only staging directory retry succeeded and a native Home refresh cleared the warning. The final editor and Cancel check succeeded. This transient observation is not a claim of new setup failure or a reason to reset data.

Native Save/replacement/clear and fresh first-time setup were deliberately exercised through isolated signed HTTP/Mongo fixtures, not by modifying the populated primary workspace. Downrange source-capture and live Nation weather acceptance remain future tasks.

## Source and review

Read current Slack docs for [conversations.list](https://docs.slack.dev/reference/methods/conversations.list/), [conversations.info](https://docs.slack.dev/reference/methods/conversations.info/), [select menus](https://docs.slack.dev/reference/block-kit/block-elements/select-menu-element/), [optional input blocks](https://docs.slack.dev/reference/block-kit/blocks/input-block/) and [blocks.validate](https://docs.slack.dev/reference/methods/blocks.validate/). Existing `channels:read`/`users:read` permissions suffice.

Self-review covered tri-state legacy compatibility, group-scoped versioned commits, server-side channel validation after UI selection, bounded requests and fail-soft discovery, no implicit workspace/channel changes, no submission-time API lookup, native Cancel behavior, safe fallback text and absence of new admin pagination. Dependent source intake/automatic scoring remains subject to its own review and fixtures.
