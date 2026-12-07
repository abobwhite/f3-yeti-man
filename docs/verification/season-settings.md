# Season scoring and shared settings verification

Scope: #95–#100, one review PR based on merged PR #104 (`0e2e6ef`). The user approved the supported Home result-panel alternative on December 7, 2026.

## Contract and acceptance evidence

| Issue | Implemented behavior | Automated evidence |
|---|---|---|
| #95 | Schema-v1 season applied/desired policy snapshots; no score/fact rewrites during migration; historical locked policy resolution; independent scoped staging/publication; legacy operations finish before persisted migration | `season-policy.test.ts`, `season-policy-safety.test.ts`, existing generation/publication/lock suites, seeded scoring signed HTTP |
| #96 | Shared field blocks, parsing, draft state, navigation and validation across setup/standalone/read-only contexts; group-isolated commits; arbitrary structured ranges; retained failed drafts and explicit refresh | `settings-editor.test.ts`, `settings-safety.test.ts`, `admin-configuration.test.ts`, signed `settings-http.test.ts` |
| #97 | Same-modal structured edit → loading → readable impact/reason → Apply → automatic progress/result; normal Modify recovery; exact-operation retry; stale/missing scoring proof requires fresh entry review | `scoring-home.test.ts`, `scoring-activation.test.ts`, `seeded-scoring-http.test.ts`, `http-smoke.test.ts`, season-policy safety regressions |
| #98 | Configured Home direct editors, no full-wizard controls; stale full-wizard open/commit denial; top result panel with textual status and Dismiss; durable actor/tenant ordering and leased latest-state publication | `setup-home.test.ts`, `home-results.test.ts`, `settings-safety.test.ts`, signed `settings-http.test.ts` |
| #99 | Exact Seasons heading; stable compact section rows with inline Modify, readable lock state, bounded pagination, shared details/ranges, Add/removal history protections; combined details+scoring publish together | `season-home.test.ts`, settings editor routing tests, season-policy safety tests and signed settings/scoring HTTP tests |
| #100 | Administrators last before review; shared selection UX and provider rules; ordinary explicit admins distinct from inherited access; atomic setup including safe designation transfer; legacy admin-review gate without nested transactions | `admin-home.test.ts`, `settings-safety.test.ts`, signed `settings-http.test.ts`, existing admin settings/authorization suites |

All HTTP integration evidence uses real Bolt signed HTTP ingress, normal OAuth, isolated real MongoDB databases and synthetic Slack/F3 transports. It does not substitute for native Slack visual verification. Assertions retain tenant, scoring, duplicate, history, lock, rollback, interruption and generation-publication guarantees.

The Home result ordering regression also detected an intentional `>` → `>=` mutation; the original source was restored immediately. Log: `/tmp/yeti-home-results-mutation.log`.

## Slack surface feasibility

Slack documents alert blocks as modal-only: [alert block reference](https://docs.slack.dev/reference/block-kit/blocks/alert-block/). The approved Home alternative uses a distinct top section with 🟢 Success / 🔴 Failed text, plain-text action scope/recovery guidance, Dismiss and a divider. Settings text does not embed transient receipts. Modal errors remain local.

Season rows use [section blocks with compatible accessory buttons](https://docs.slack.dev/reference/block-kit/blocks/section-block/), rather than a message-only/native table. The structured scoring editor retains the existing [layout block](https://docs.slack.dev/reference/block-kit/blocks/layout-block/) mobile/older-client fallback and Edit range controls.

Slack's unauthenticated public `blocks.validate` accepted complete synthetic Home and modal view payloads (`{"ok":true}`): `/tmp/yeti-settings-validate-home.log`, `/tmp/yeti-settings-validate-modal.log`. No message was posted and no credentials were transmitted for validation.

## Review-boundary gates

Final gate results and the checked source/test/tooling snapshot are recorded in `PROGRESS.md`. Earlier failed/interrupted logs remain available; none is presented as passing evidence for newer code.

Focused examples include `/tmp/yeti-season-flow-http-final.log`, `/tmp/yeti-settings-http.log`, `/tmp/yeti-http-smoke-settings.log`, `/tmp/yeti-draft-recovery-db.log`, `/tmp/yeti-season-legacy-readonly.log` and the final full/Docker gate logs listed in the handoff.

## Remaining native sandbox verification

The existing native Slack Home was inspected read-only and still showed cached old controls. The running sandbox service, persistent data, credentials and tunnel were not restarted, reconfigured or reset. A public CLI Builder preview was unavailable because no public CLI workspace authentication was present; payload validation succeeded independently.

New native desktop/web/mobile screenshots and live edit-through-result verification remain pending deployment of this branch to the sandbox with the user's authorization. Do not treat earlier entry-receipt screenshots, synthetic HTTP delivery or the public shape validator as evidence that the new native layouts/wrapping have been inspected. The PR remains draft for review and this remaining live acceptance work; do not merge or close the six issues without user review.
