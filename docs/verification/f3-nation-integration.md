# F3 Nation integration evidence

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
