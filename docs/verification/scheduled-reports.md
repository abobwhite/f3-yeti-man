# Scheduled reports acceptance

Use F3 Slack App Testers for the selected manual checks. Begin with paused configurations. Enabling a schedule explicitly authorizes its recurring channel posts; choose an intended staging channel where Yeti Man is invited, then pause/archive the schedule after testing.

1. Home → Scheduled reports → Manage reports. Create a paused report for the current season, with a name, destination, daily/weekly frequency, weekday when applicable, and HH:mm time in the displayed timezone. Verify a unified list, name-only season options and a sensible current-season default; no schedule is created until Save.
2. Switch Frequency between Daily and Weekly: Day appears only for Weekly and other entered values remain intact. Modify/add/reorder/remove report sections; Remove is red. Try regional points, AO standings, AO Leaders and cold counts. Verify AO Leaders requires a local AO, details are limited to the selected report, and AO standings always include every AO. Other PAX sections default to 20 rows. No personal `/yeti me` option appears.
3. Optionally preview. Schedule/destination instructions appear outside the divider-bounded report content. Confirm season, destination, selected section order/details, AO total and AO/regional points, ≤32°F counts, singular points, 40-point completion mark, date/time format and next eligible run. No channel message is posted by preview. Footer Back returns to settings with inputs intact. Back/Leave from settings discards the proposal.
4. Save paused directly without Preview; the schedule remains paused. A quick success closes automatically; a quick failure shows a red error at the top while preserving values for retry. Slower saves close within Slack’s response deadline and report their eventual success/error through Home. Modify and save it directly as enabled with an intended future time. Confirm one composed channel post when due, without a Scheduled line. Backblast replies OFF must not stop a scheduled report.
5. If results exceed the PAX row limit, use Show All as an eligible ordinary member. Full results appear privately; the channel post stays unchanged. Scheduled posts and private full results use actual linked Slack handles. Confirm PAX names open their Slack profiles, including on the cold leaderboard. No raw user/entry IDs or patch terminology appear.
6. Inspect the report's run history, last success/failure and next run. Pause stops future runs. Resume opens settings for explicit saving before enabling. Archive retains history and offers duplication for another explicitly selected season. An ordinary member cannot configure reports.
7. An unsupported/shared destination or missing bot invitation must fail visibly without a fallback channel or partial save. Inaccessible destinations do not prevent an authorized admin from pausing/archiving the saved configuration.

Automated tests cover daily/weekly recurrence, gaps/folds and half-hour/quarter-hour offsets, exact inclusive season cutoff, future/past/custom seasons, shortening/extension, locked reads and recalculation deferral, current snapshot and destination/state/installation fences, cross-region/admin isolation, concurrent schedulers, stale workers, rollback, lost acknowledgments, rate-limit retry, process termination and uncertain-send quarantine. These checks use isolated MongoDB and fake Slack, not the primary staging data or channels. Do not alter the live competition season merely to reproduce cutoff/concurrency cases.

## Acceptance evidence

| Cases | Automated evidence |
|---|---|
| AUTO-A1–A3: independent schedules, catalog, explicit season and authorization | `tests/unit/reporting/automation-presentation.test.ts`; `tests/integration/reporting/automations.test.ts`; signed `automation-http.test.ts` |
| AUTO-A4: intended local recurrence, cutoff and revised dates | `tests/unit/reporting/automation-rules.test.ts`; final-boundary and shortening/extension integration cases |
| AUTO-A5: stale revisions, revoked destinations, concurrency, restart and uncertain sends | Real-Mongo integration cases include a killed child writer, stale lease rejection, transactional rollback and durable save replay |
| AUTO-A6: reply setting independence, locked scoring and recalculation deferral | Real-Mongo integration asserts independent dispatch, locked snapshot reads and deferral during scoring updates |
| AUTO-A7/A9: shared metrics, AO/regional totals, optional details and cold counts | Pure composite renderer tests plus existing reporting metrics/presentation suites |
| AUTO-A8: coalescing, durable status and private recovery | Real-Mongo run/job history, rate-limit and crash tests; signed private Show All flow; UI status tests |

Layout validation uses synthetic Home and modal payloads (including the complete 40-schedule list) and scheduled-message blocks through Slack's unauthenticated validator. Screen-reader/notification fallback text remains present and is checked by renderer assertions; no messages are posted by validation.

## Report status controls

- Confirm new lists hide archived reports. Show archived includes them; Hide archived excludes them. Opening Manage and using Back preserves the selected filter.
- Check the 🟢 Enabled, 🟡 Paused and ⚪ Archived labels in list and detail views.
- Archive opens a confirmation. Cancel leaves the report unchanged. Confirm archives it and returns to the list; a default list no longer includes it.
- Resume a paused report directly: no editor or Save step, enabled status updates immediately. Stale clicks and invalid destinations/seasons show an error with current controls available.
- Manage an archived report and choose Unarchive. It returns as paused with history intact; resuming is a separate explicit action. The 40-unarchived limit still applies.
- Clear a Home result notification using the Clear button.
