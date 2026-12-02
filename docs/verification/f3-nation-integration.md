# F3 Nation integration evidence

Current user clarification: there are no deployed legacy configurations. F3 Nation exclusively owns the region/AO/workout directory. Manual directory fields, add/remove controls, legacy linking modes and identity-migration selectors are removed; seed profiles now accept official IDs/channel mappings and resolve directory facts from the API. Earlier compatibility descriptions below record previous verification, not current supported behavior. The user confirmed the corrected AO names and workouts natively; the latest Workouts row layout awaits native retest.

Task: [#101](https://github.com/abobwhite/f3-yeti-man/issues/101). Requirements: [F3API-01–07](../spec/f3-nation-integration.md). Base: `0912845` (reviewed PR #89).

## Contract and live read probes — December 2, 2026

Inspected the [API reference](https://api.f3nation.com/docs) and its [OpenAPI 6.14.0](https://api.f3nation.com/docs/openapi.json). No webhook/subscription operation is documented. The `Client` header is required; directory queries use bracket-array parameters. Public reads omit AO channel metadata. Server-side authorized AO reads can return `meta.slack_channel_id`. Instance and attendance success schemas are unspecified in OpenAPI, so the adapter uses narrow Zod schemas verified with actual reads and synthetic tests.

A read-only smoke test exercised the implemented directory and Backblast readers using the operator-supplied local environment key. It returned 1 searched region, 11 active AOs, 6 AOs with recurring first-F schedules, 11 channel suggestions and a matched posted Backblast with 6 actual attendees and 1 Q. Only these aggregate results were printed. No credential, contact, attendance roster or raw response fixture was committed. The adapter sent GET requests only; it created no Slack messages or official F3 data.

## Automated evidence

- `tests/unit/workspace-foundation/f3-nation.test.ts`: required headers/auth separation; complete pagination; schedule normalization/deduplication; unscheduled AOs; cache reuse; malformed/foreign data; sanitized failure, rate-limit, redirect and size limits.
- `tests/unit/workspace-foundation/f3-setup.test.ts`: all-AO mapping; canonical read-only facts; minimal persistence encoding; explicit legacy identity linking; region/AO identity protection; rendered directory controls.
- `tests/integration/workspace-foundation/f3-nation-setup.test.ts`: real isolated MongoDB transactions, two tenants, minimal linked persistence, immutable audit snapshots, version conflicts, private/foreign/uninvited channel rejection, changed/added/removed upstream AOs, outages, actor/view/version-bound suggestions and Cancel without saving.
- `tests/integration/entry-capture/http-smoke.test.ts`: signed HTTP region suggestions (including foreign actor rejection), official AO/schedule selection, durable atomic setup, minimal stored references and subsequent private Save/Modify/Cancel/summary delivery with synthetic F3 responses. The fixture intercepts only the fixed F3 origin; it makes no live F3 request.
- `tests/unit/workspace-foundation/configuration-runtime.test.ts`: option-load acknowledgment, malformed requests and upstream-error isolation alongside existing handler recovery.
- `tests/unit/f3-ingestion/f3-backblast.test.ts`: exact/scoped lookup, ambiguous/not-found/foreign results, posted-Backblast evidence, actual attendance, deduplication, Q/Co-Q candidates, planned/HC rejection, count/FNG warnings and API failure.
- Mutation probe: inverted the region-scope comparison in `validateLinkedSetup`; the setup unit tests failed as expected. Restored the source before final checks. Probe log: `/tmp/yeti-f3-mutation.log` (untracked).

Full repository gate and checked source fingerprint are recorded in `PROGRESS.md` after completion. The first sandboxed targeted integration attempt failed because local sockets were denied; the same isolated tests passed with local-process permission. The first full gate exposed the old HTTP test’s manual-directory assumption; it was updated to cover the requested searchable setup, and the isolated HTTP flow passed. Two additional failures were database timing/startup errors; the unchanged C1 checkpoint passed in isolation. The final gate uses idle-sleep inhibition. No assertion, deadline or coverage threshold was relaxed.

## Remaining acceptance

Automatic Slack Backblast ingestion is not implemented by this PR. [T24–T30/C4](../spec/SPEC-f3-ingestion.md#implementation-task-links) still require trusted per-installation Slack identities and sanitized real notification fixtures, durable inbox/outbox/capture wiring, event-to-thread/source reconciliation, reply-toggle races and saved/archived/locked duplicate protection with live Slack evidence. This PR supplies the read adapter to that future pipeline and changes the specification to prefer official API facts.

F3 user IDs remain external candidate identities; no automatic Slack-name matching or competition credit occurs. Explicit local Slack attendance remains required. Existing legacy installations/seed data are not automatically relinked. Native Slack UI acceptance for the new directory controls remains unverified; automated rendering and provider/handler tests are evidence of code behavior, not a claim of a live Slack walkthrough.

## Native AO-list correction

The user confirmed native Slack steps 1–3 (opening configuration, linking action and region search/selection), then reported that the AO list should contain the six Kingdom workout AOs. Read-only probes confirmed the org API labels five specialty/channel organizations as `ao` as well. There is no workout-only org filter. The corrected directory intersects active regional AO organizations with the parent IDs of active public `first_f` events. It does not use a name allowlist, channel names, or location presence as a proxy. Events without weekly defaults still establish workout membership. The live corrected reader returned exactly Farm Haus, The Colosseum, Chuckletown, The Pony Show, Running with Animals and Braveheart.

Regression tests cover specialty/no-event, second-F, private and inactive-only organizations; retain first-F AOs without weekly defaults; and remove excluded draft-only rows on refresh while retaining saved historical identities as inactive. The membership regression failed before the fix. To retest an already open native draft, return to Region and click Next to reload the AO list (directory cache lifetime is 60 seconds). Native steps 4 onward remain pending.

Correction validation: `caffeinate -i npm run check` exit 0, 192 unit / 113 integration tests, 99.31% lines / 92.07% branches (305 tests during coverage). Log: `/tmp/yeti-f3-ao-filter-check.log`; checked source snapshot is recorded in `PROGRESS.md`.


## API-only setup and workout layout

AO details now render a bold Workouts heading and aligned rows using full weekday names, Monday–Sunday order and ascending times within a day. Source arrays are not reordered. The empty-state guidance remains. The complete synthetic AO modal passed Slack's public `blocks.validate` without authentication or posting. The updated modal uses compact ordinary-text day/time lines, such as Monday · 05:00, without code fences, monospace styling or a gray code box. Full-width Slack section fields were removed after native review showed the fixed column gap was too wide. The AO mapping screen shows all AOs in one list without page controls, including when reopening a draft with a stale page number. Each AO has an adjacent Edit AO button; regions above 90 AOs use a complete compact list and editor selector to respect the modal block limit.

Removed manual setup paths and legacy flags/identity controls. The normal setup flow always searches F3 regions. Setup validation rejects missing official region/AO IDs and checks canonical facts against the directory provider. Persisted configurations require official references and store mappings rather than editable directory facts. Local seed profiles reject manual `regionName`, AO `name` and `schedule`; their application resolves names, activity and times from F3 Nation before the normal atomic configuration/season save. Existing OAuth, tenant/admin, channel access, optimistic version, duplicate, lock and immutable-history assertions remain covered. Removed tests exercised deleted manual directory controls; replacement tests assert the controls/forged actions are rejected and API-provided facts cannot be edited.

The broader domain tests now use explicit synthetic F3 directory ports. Child crash-recovery fixtures recreate their synthetic upstream snapshot from test audits. No production directory fallback or manually invented local workout schedule remains. Full-gate results and the checked source fingerprint are recorded in PROGRESS.md.

Final API-only/display gate: isolated random-port Docker replica set, `caffeinate -i npm run check` exit 0; 190 unit / 113 integration tests, 99.28% lines / 92.00% branches (303 tests during coverage). Log `/tmp/yeti-api-only-check.log`. No deadlines, thresholds or invariant assertions were relaxed. Only documentation followed the checked executable snapshot in PROGRESS.md.


## Ordinary workout text and single AO list

The final follow-up replaces workout code fences with normal-text section fields. It removes AO mapping pagination and moves Edit AO next to each normal list row. All supported 100 AOs remain visible; above 90 AOs the complete compact list and editor selector stay within Slack block/text limits, including long names. Tests cover stale page metadata, full list membership, full weekday/time ordering, source immutability and selected editor identity. The signed HTTP smoke locates the inline editor accessory and passes the actual setup/Save/Modify/Cancel/summary flow.

Final gate: `TEST_DB_MODE=docker MONGODB_URI=<isolated random-port replica set> caffeinate -i npm run check`, exit 0, 192 unit / 113 integration tests; all 305 coverage tests passed, 99.30% lines / 92.04% branches. Log `/tmp/yeti-layout-verified.log`. Both final synthetic modals passed public Slack `blocks.validate`. Native rendering awaits user retest by reopening configuration/AO details; no real messages were sent. Checked executable fingerprint is recorded in PROGRESS.md.


## Compact workout spacing follow-up

Native review confirmed the ordinary text was better but the fixed section-field columns placed times too far from weekdays. AO details now render one compact ordinary-text line per workout (Monday · 05:00), retaining Monday-first/time ordering, source immutability and empty-schedule guidance. No code fences or full-width field columns remain. The existing single AO list is unchanged.

Full gate exit 0: 192 unit / 113 integration tests, all 305 coverage tests passed, 99.28% lines / 91.95% branches. Log `/tmp/yeti-compact-check.log`. Slack public validation accepted the synthetic final modal. No real messages were sent. Native compact spacing awaits user retest; checked fingerprint is in PROGRESS.md.
