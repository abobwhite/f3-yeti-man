# Nation editing and official workout linking (#107)

## Automated acceptance

- Writer/permission/rules/view unit tests: fresh metadata and weather siblings, provider backup, explicit correction fingerprints, unchanged/replayed no-write, scope and role denial, unknown results, exact decimal rounding, actor-bound expiring UI metadata and bounded layouts.
- `manual-nation-ledger.test.ts`: manual adoption with automatic capture off; immutable before revision; source/read/actor/tenant/archive guards; both old and new seasons locked against a move.
- `manual-nation-linking.test.ts`: nonparticipating foreign region/AO, original timezone and downrange destination, local PAX only, no automatic upload of local temperature; five-minute linked refresh and no network work when off/locked/archived.
- `nation-edit-workflow.test.ts`: no draft on preview/Cancel, no-write adoption, confirmed Nation-first scoring, metadata preservation, explicit corrections, lock/config/permission changes, remote-only success, unknown-outcome read recovery, cross-operation write quarantine, rollback at write-intent/lock acquisition/release boundaries, stale-owner rejection and real child-process death at the persisted write boundary. Fault injection after local commit, followed by a source version change, verifies the durable success receipt survives without another revision/write.
- `nation-edit-http.test.ts`: actual signed HTTP actions/submissions against the composed app, slow Nation reads acknowledged promptly, missing-weather action, Cancel/preview/Save/result, closed result recovery with `/yeti nation`, unchanged editor Save, explicit negative-half correction, region/AO/event search/reset, manual adoption and linked `/yeti edit` routing.
- Existing scoring/tenant/duplicate/lock/outbox suites remain mandatory. Run `npm run check` with an isolated real MongoDB replica set; preserve coverage thresholds. Run public `blocks.validate` on synthetic views and review text limits/labels separately.

## Manual staging checks

Use the existing `f3slackapptesters.slack.com` installation. Select a Backblast intentionally before any Save: these operations update real Nation staging metadata and Yeti competition data.

1. On a missing-weather Backblast notice, choose **Add temperature**, enter a decimal and Cancel. Reopen: no draft/value or entry was saved. Preview then Cancel likewise changes nothing.
2. Preview and Save a deliberately chosen temperature. Confirm the result and original thread summary. In Nation, check `meta.weather.temperature_f`, manual attribution and unrelated metadata. In Yeti, check exact temperature, rounded scoring degree and points.
3. Reopen the linked editor: it is prefilled. Preview/Save unchanged; confirm no new upstream update or fact revision. Then explicitly correct the temperature and check both Nation and Yeti. Edit the Backblast in Nation and confirm manual weather survives.
4. Close a pending result and use `/yeti nation` to reopen it. If a result is uncertain, use **Check Nation result**; do not create another write to bypass uncertainty. Existing points must remain intact until confirmation.
5. From an unlinked manual summary, choose **Link F3 Nation**. Select another region/AO/date/exact posted workout. Confirm parent changes reset the selected event, preview shows destination/local attendance/score changes, and adoption preserves old manual history without uploading its temperature.
6. Check a downrange workout from a nonparticipating region. Only current workspace PAX receive credit. Confirm the configured downrange destination and original AO timezone are represented correctly.
7. Check permission denial with a user lacking Nation editor/admin rights. Opening/adopting existing facts may work; adding/correcting weather must fail without changing points. Check locked-season rejection and capture-off explicit Save. After unlock/enabling capture, current accepted linked facts should refresh without duplicate summaries.

Nation provider weather capture is not deployed in staging as of the user's December 9 confirmation. Automatic provider-backed capture acceptance remains deferred until that deployment. No live POST or test Slack message was performed during implementation. Accepted read/merge/write preserves metadata from the final read but cannot prevent another Nation client changing it during the POST window; see the [contract](../spec/nation-weather-correction-contract.md).
