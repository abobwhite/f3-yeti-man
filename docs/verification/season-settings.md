# Season scoring and shared settings verification

Scope: #95–#100, one review PR based on merged PR #104 (`0e2e6ef`). The user approved the supported Home result-panel alternative on December 7, 2026.

## Contract and acceptance evidence

| Issue | Implemented behavior | Automated evidence |
|---|---|---|
| #95 | Schema-v1 season applied/desired policy snapshots; no score/fact rewrites during migration; historical locked policy resolution; independent scoped staging/publication; legacy operations finish before persisted migration | `season-policy.test.ts`, `season-policy-safety.test.ts`, existing generation/publication/lock suites, seeded scoring signed HTTP |
| #96 | Shared field blocks, parsing, draft state, navigation and validation across setup/standalone/read-only contexts; group-isolated commits; arbitrary structured ranges; retained failed drafts and explicit refresh | `settings-editor.test.ts`, `settings-safety.test.ts`, `admin-configuration.test.ts`, signed `settings-http.test.ts` |
| #97 | Same-modal structured edit → loading → readable impact/reason → Apply → automatic progress/result; normal Modify recovery; exact-operation retry; stale/missing scoring proof requires fresh entry review | `scoring-home.test.ts`, `scoring-activation.test.ts`, `seeded-scoring-http.test.ts`, `http-smoke.test.ts`, season-policy safety regressions |
| #98 | Configured Home direct editors, no full-wizard controls; stale full-wizard open/commit denial; top result panel with textual status and Dismiss; durable actor/tenant ordering and leased latest-state publication | `setup-home.test.ts`, `home-results.test.ts`, `settings-safety.test.ts`, signed `settings-http.test.ts` |
| #99 | Exact Seasons heading; stable compact section rows with inline Modify, readable lock state, unified lists, shared details/ranges, Add/removal history protections; combined details+scoring publish together | `season-home.test.ts`, settings editor routing tests, season-policy safety tests and signed settings/scoring HTTP tests |
| #100 | Administrators last before review; shared selection UX and provider rules; ordinary explicit admins distinct from inherited access; atomic setup including safe designation transfer; legacy admin-review gate without nested transactions | `admin-home.test.ts`, `settings-safety.test.ts`, signed `settings-http.test.ts`, existing admin settings/authorization suites |

All HTTP integration evidence uses real Bolt signed HTTP ingress, normal OAuth, isolated real MongoDB databases and synthetic Slack/F3 transports. It does not substitute for native Slack visual verification. Assertions retain tenant, scoring, duplicate, history, lock, rollback, interruption and generation-publication guarantees.

The Home result ordering regression also detected an intentional `>` → `>=` mutation; the original source was restored immediately. Log: `/tmp/yeti-home-results-mutation.log`.

## Slack surface feasibility

Slack documents alert blocks as modal-only: [alert block reference](https://docs.slack.dev/reference/block-kit/blocks/alert-block/). The approved Home alternative uses a distinct top section with 🟢 Success / 🔴 Failed text, plain-text action scope/recovery guidance, Dismiss and a divider. Settings text does not embed transient receipts. Modal errors remain local.

Season rows use [section blocks with compatible accessory buttons](https://docs.slack.dev/reference/block-kit/blocks/section-block/), rather than a message-only/native table. The structured scoring editor uses native top-level input blocks for Min °F, Max °F and Points. Native desktop testing showed nested layout inputs bypassed Slack’s unsaved-form warning; stacked native inputs restore Keep Editing / Leave and work without a layout fallback.

Slack's unauthenticated public `blocks.validate` accepted complete synthetic Home and modal view payloads (`{"ok":true}`): `/tmp/yeti-settings-validate-home.log`, `/tmp/yeti-settings-validate-modal.log`. No message was posted and no credentials were transmitted for validation.

## Review-boundary gates

Final gate results and the checked source/test/tooling snapshot are recorded in `PROGRESS.md`. Earlier failed/interrupted logs remain available; none is presented as passing evidence for newer code.

Focused examples include `/tmp/yeti-season-flow-http-final.log`, `/tmp/yeti-settings-http.log`, `/tmp/yeti-http-smoke-settings.log`, `/tmp/yeti-draft-recovery-db.log`, `/tmp/yeti-season-legacy-readonly.log` and the final full/Docker gate logs listed in the handoff.

## Native staging verification

On December 7, 2026, the user confirmed `f3slackapptesters.slack.com` as the primary testing workspace, connected to F3 Nation staging data. The active bot installation matches the running configuration and staging API. Both configured official AO/channel mappings were verified against the API and Slack membership/channel metadata. The ignored local seed profile was aligned with this existing configuration; its prior version and a database baseline remain private in `/tmp`. The running service, database, credentials and tunnel were preserved without restart or reset.

Native Slack desktop inspection verified the direct Home sections, compact season row with integrated Modify, shared season details and structured scoring fields. Using the existing unchanged bands, the same modal advanced through automatic loading, impact/reason, Apply, automatic progress and Success. The preview showed 10 retained active entries and attendance points of 19 → 19. Closing the modal exposed the supported top-of-Home Success panel; Dismiss removed it. The independent administrator editor loaded the existing designation and Cancel left access unchanged. Desktop Home and scoring-editor screenshots were inspected through native computer use.

A read-only postflight compared the private baseline with current persistence: all 10 entry documents and 14 entry revisions matched exactly, published points were unchanged, and configuration/mappings plus season label/dates/timezone/lock state were unchanged. The scoring operation completed with no pending work. The no-op Apply intentionally added policy/generation/operation audit history. Private evidence: `/tmp/yeti-season-settings-live-baseline.json`, `/tmp/yeti-season-settings-live-after.json`, `/tmp/yeti-season-settings-postflight.mjs`; identifiers and data are not committed.

Mobile/web wrapping, native failure/recovery, and native first-time setup remain unverified. Initial setup was not reset on the populated staging installation; signed HTTP tests cover that path, including Administrators last. Automated delivery and shape validation are not claimed as native evidence for those remaining cases. The PR remains draft for review; do not merge or close the six issues without user review.

## Review follow-up: Cancel and Home separation

Explicit Cancel/confirmed Leave now ends unsaved season/scoring sessions rather than offering their edits on reopen. This includes the structured editor, preview loading, failed preview and impact review. Back continues editing the current session; closing accepted Apply work preserves its progress and recovery. Preview workers also suppress late success/failure rendering for cancelled drafts.

The signed HTTP regression `Cancel discards season and scoring edits before preview, during loading and at impact` reproduced the missing loading-close handling before the fix. It verifies reopened forms use saved labels/bands and no recalculation was queued. Unit tests cover Cancel routing, Back retention and Back from failed-preview close metadata. Six Home dividers group section information with its controls; Slack’s public validator accepted the complete synthetic Home (`/tmp/yeti-cancel-home-validation.log`).

Native desktop verification in the primary staging workspace inspected the divider layout and previewed a temporary label plus a 5 → 6 point range change, then Cancelled without Apply. Reopening showed the original label and 5 points. Read-only postflight again confirmed exact preservation of 10 entry documents, 14 entry revisions, published points, configuration/mappings and season details, with no pending scoring work (`/tmp/yeti-cancel-staging-postflight.log`). No public test message was sent.

Follow-up full gate passed: `npm run check` against the disposable Docker replica set, 234 unit / 388 coverage / 154 integration tests, 97.90% lines / 91.51% branches (`/tmp/yeti-cancel-final-check.log`). The earlier fixture-startup failure and its correction are recorded in `PROGRESS.md`; no executable/test/tooling edits followed the passing gate.

## Review follow-up: native temperature-range warning

The prior follow-up verified discard after Cancel, but did not verify the warning before closing. Temperature-range fields now use native top-level inputs instead of nested layout blocks. Native Slack desktop testing changed 5 points to 6, clicked Cancel and observed “Are you sure you want to leave?” with Keep Editing / Leave. Keep Editing preserved the form; cancelling again and choosing Leave discarded it. Reopening showed 5 points. Cancelling an unchanged form closed normally. Read-only staging postflight preserved all 10 entries, 14 revisions, awarded points and saved settings (`/tmp/yeti-range-warning-staging.log`). No Apply or public message was sent.

Native-warning full gate passed: `npm run check` on a disposable Docker replica set, 235 unit / 389 coverage / 154 integration tests, 97.90% lines / 91.38% branches (`/tmp/yeti-range-warning-check.log`). No executable/test/tooling changes followed that gate.

## Review follow-up: Seasons-only scoring and unified lists

Removed the duplicate Home Temperature ranges & points section and persistent “Competition setup is confirmed” sentence. Scoring opens through Season Modify; cached old scoring buttons now enter the season editor. The dismissible result panel remains reserved for action outcomes.

All admin lists, setup review details, season-lock catch-up impact, scoring impact and legacy status show the complete list with no page controls. Legacy draft page numbers do not hide items. AOs remain one list, including long Home summaries without truncation. Views that exceed Slack’s hard 100-block limit show an explicit capacity notice and no submit action instead of a partial review. Reporting and upstream directory API pagination are outside admin settings and remain unchanged.

Native primary-workspace verification refreshed Home (no duplicate scoring section or confirmed sentence), opened scoring through Seasons and observed all six ranges plus the complete 19 → 19 impact with no page controls. Cancelled without Apply. Read-only postflight preserved all 10 entries, 14 entry revisions, published points, configuration and season details (`/tmp/yeti-unified-staging.log`). The user accepted the current behavior for now when requesting PR finalization; horizontal fields are deferred and the working native warning is preserved.

The final unified-admin gate passed on the disposable Docker replica set: `npm run check`, 242 unit / 396 coverage / 154 integration tests, 97.93% lines / 91.43% branches (`/tmp/yeti-unified-complete-check.log`). The earlier run was stopped for the read-only-policy boundary fix; another run exposed an obsolete checkpoint expectation requiring the removed Home scoring control. Its replacement explicitly asserts absence and retains all tenant/admin invariants. No executable/test/tooling changes followed the passing gate. Complete synthetic Home/modal payloads passed public validation (`/tmp/yeti-unified-validation.log`).

PR finalization: the user accepted the current state for now. Finalization updates documentation and removes draft status; application code remains the checked `e88b21d` implementation. Horizontal rows are deferred. The native verification limits above remain documented; no additional execution evidence is inferred from the approval.
