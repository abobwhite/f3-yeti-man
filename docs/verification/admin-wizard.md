# Admin configuration wizard (#83)

Historical verification record. The current [season settings verification](season-settings.md) supersedes its scoring layout: native top-level fields now provide Slack’s Keep Editing / Leave warning, and admin lists now display complete unified lists without pagination.

## Scope

This task replaces setup text syntax with guided Slack forms and permits later eligible edits. It is independent of draft PR #82. The user explicitly deferred #16 entry-capture live verification until configuration UX improves; no entry-capture smoke completion is claimed here. After #83 merges, PR #82 must be rebased and its old setup HTTP fixture adapted to these wizard steps before its verification resumes.

The flow is Region → AOs → Seasons → Scoring → Integrations → Review. Add/Edit screens return to their list. There is one final confirmation; navigation edits only an actor/tenant-bound draft. Draft edits expire after an hour of inactivity. Cancel does not change committed settings. Confirm durably queues a job and closes the modal. App Home is the result receipt; expected validation failures retain the proposal and offer Continue draft. Stale configuration or season versions require reopening and reviewing current settings rather than silently overwriting another admin's changes.

## Controls

- Region name example: The Kingdom. Timezone uses human-readable US choices, defaulting to Central Time (Chicago), with IANA identifiers used internally. Existing configured timezones are retained, including those outside the initial choice list. Daylight saving follows the stored timezone.
- AO list supports Add, Edit, Remove and Restore for retained inactive AOs. Name is a text field; channel is a public-channel picker. New/changed/reactivated mappings accept any local public channel name and require bot access and admin channel membership. Missing app invitations are collected across the selected channels and reported by channel name and ID; setup stays incomplete and the proposal remains editable until the app is invited. Long channel lists are split into plain-text sections without truncation. Unchanged mappings validate tenant/bot access without requiring the current designated admin to join every AO. Renamed channels retain their ID mapping without naming-prefix warnings.
- All list Add buttons (AOs, workouts, seasons and scoring ranges) sit on their own row below the list and paging controls. Remove buttons use Slack danger styling; restore/edit controls remain neutral.
- Workouts use weekday and 96 quarter-hour choices, rendered with readable times. Multiple workouts per day are supported; duplicate day/time pairs are rejected. Existing non-quarter-hour times are retained as saved options rather than rounded or silently changed. Add/Remove controls and pagination preserve values across refreshes.
- Seasons have a label, start date and end date. Stable identifiers/selectors are internal. Dates cannot overlap or exclude retained entries. Locked seasons are read-only. Only unused unlocked seasons can be removed; removal is audited.
- Scoring uses narrow Min °F, Max °F and Points inputs with short field labels and no numbered band names. Each range has a danger-styled Remove Range button immediately below it. Add Range is on a separate row below the list and appends blank required inputs, opening their page without leaving Scoring. Slack layout rows support at most three cells, so controls sit below the three numeric columns rather than forcing an unsupported fourth cell. Mobile clients stack the fields. An older-client fallback shows each range with an Edit range button opening a compatible individual form. Lists page instead of truncating. Previous/Next buttons have distinct Slack action IDs, including middle pages where both are visible; review navigation preserves the complete proposal. Policies must cover every integer from -40 through 120 exactly once, with nonnegative safe-integer points.
- Automatic Backblast replies use an On/Off control. F3 Nation app user is a Slack user picker, required only when replies are On. The selected account must be a current local app/bot user; a human or foreign account cannot activate replies.

Once competition entries exist, scoring is read-only pending #20–#23's impact-preview/recalculation workflow. Timezone changes and existing AO channel relocations also require a separately reviewed migration. Removed AOs retain stable identities; display/schedule edits never rewrite entry snapshots. No lock/unlock, designated-admin management, ingestion or reporting feature is added by this task.

## Persistence and verification

Foundation owns configuration drafts and audited settings. A typed backend bridge lets the ledger own season/date/history checks; the foundation UI does not import ledger implementations. Final confirmation rechecks current authorization and expected configuration/catalog versions in one shared MongoDB session, and atomically writes settings, immutable policy/configuration revisions and season audits with the draft result. Channel/member checks run outside transaction callbacks; Slack Home publication happens afterward and cannot turn committed success into failure.

`configuration-save` uses the existing durable dispatcher. A job binds the exact draft operation key, tenant and original actor. Duplicate worker delivery does not reapply settings. Queue failure rolls back the draft transition. Pre-commit eligibility, validation and connection failures preserve an editable proposal with correction/retry guidance. Database outages leave the worker pending with bounded retries; if the job reaches a terminal state, Home rechecks the authoritative draft and recovers an uncommitted proposal for confirmation with a new operation key. A committed result stays saved even if its acknowledgment or Home publication is lost. Resuming advances the editor generation, invalidating older windows; expired drafts require starting again. Delayed modal closes cannot cancel newer draft generations or accepted saves. Malformed stored configuration is rejected rather than treated as a fresh setup.

Focused evidence is in:

- `tests/unit/workspace-foundation/configuration-{wizard,wizard-views,rules,runtime}.test.ts`: field transformations, draft decisions, timezone/time choices, add/remove/restore/navigation, guards, rendering, metadata, eligibility errors, Slack acknowledgment behavior and worker publication order.
- `tests/integration/workspace-foundation/admin-configuration.test.ts`: real replica-set initial/later atomic saves, rollback, current roles, tenant denial, generation-bound cancellation, enqueue failure, duplicate delivery, scoring/first-entry race, stale catalogs, locked/referenced seasons, immutable audits and malformed-document rejection.
- Existing setup, ledger and capture suites retain their scoring, identity, configuration-fence, season-fence and snapshot assertions.

Commands:

```sh
npm run test:module -- workspace-foundation
npm run check
COMPOSE_PROJECT_NAME=yeti-admin-verify npm run test:integration:docker
```

Full and Docker checks run in PR/main CI. Synthetic wizard payloads are also checked with Slack's public `blocks.validate` method (no credentials or real workspace posts). Block validation checks payload shape; unit tests separately enforce pagination/count bounds and older-client fallback, and live review is needed to confirm client rendering.

Automated results, the checked revision and the current handoff are recorded in `PROGRESS.md` and the PR. Live configuration walkthrough results remain pending user review. Entry-capture live verification is intentionally deferred, not passed or skipped as success. Keep all credentials in ignored local environment files; no tokens, request captures or raw rosters belong in evidence.
