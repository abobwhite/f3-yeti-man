# Manual competition reports — #26

## Behavior

Use `/yeti leaderboard`, `/yeti aos`, `/yeti ao <AO name>`, `/yeti cold`, or `/yeti me`. Add `season:<selector>` for an explicit configured season. Cold counts optionally accept `ao:<AO-name-with-hyphens>`; AO results accept a full name, local AO ID, or channel ID. Invalid or ambiguous selectors never silently switch scope. `/yeti help` lists the commands.

Results are ephemeral and available to active local members after setup, even with automatic capture disabled or the selected season locked. Twenty rows appear per page with stable competition ranks, plain labels and stable identity IDs. Personal history is limited to the invoking member and includes zero-point entries and accessible summary links. AO points aggregate all credited attendance before pagination; AO-specific PAX rows retain regional points and regional patch status. Cold counts use the exact accepted actual reading at or below 32°F, independent of scoring bands or rounded scoring temperature.

Snapshots expire after **15 minutes**, matching the existing ledger read receipts. Refresh explicitly generates a new snapshot for the original query/season/channel. Corrections, archive/restore season fences and scoring publication invalidate old pages. During recalculation, the last complete generation is labeled and cannot be shared. Previously published messages remain historical snapshots.

Share appears only for a verified writable local public invoking channel where the member and app have access. DM/private/shared/inaccessible conversations remain private-only; no automatic AO destination is chosen. Share queues exactly the reviewed page, timestamp, labels, metrics and history links. Access and snapshot freshness are checked again before posting. Repeated clicks on that page reuse one durable operation. Explicit rate limits can retry; a timeout or process death after send initiation is quarantined and never blindly reposted. Reusing Share shows the existing request status. Report metrics use only accepted ledger snapshots. Existing setup validation still consults the F3 Nation App directory; reporting does not fetch upstream Backblast/weather/attendance facts or write upstream.

## Automated evidence

- Pure rules cover points/days/attendance, deduplicated PAX, 39/40/41 patch boundaries, AO/regional comparison, competition ties, exact fractional cold thresholds, personal identity and command validation.
- Real-Mongo tests cover actor-bound opaque pages, TTL checks, refresh after mutation, label consistency, tenant/freshness guards, durable repeated Share and unknown-send quarantine. Existing consistent-read tests exercise concurrent snapshots, published-generation transitions and stale receipts.
- Signed local HTTP smoke uses synthetic Slack/F3 endpoints and isolated MongoDB. It verifies private responses, acknowledgements within three seconds, all five commands, explicit/unknown seasons, personal spoof denial, DM Share suppression and one exact public page despite repeated clicks.
- Public unauthenticated Slack validation checks private/shared reports, history links, full pages, empty and pending-scoring layouts. It sends no workspace messages.

## Deliberate staging checks

Use `f3slackapptesters.slack.com`; preserve its data and current settings. These checks deliberately share real staging competition data only when you select Share.

1. Run each report in an app-invited local public channel. Confirm the result is visible only to you and contains the expected season/date interval/timezone, generation and generated-at time.
2. Compare points and positive-point days with known saved entries. Check AO totals multiply points by unique credited PAX, while personal history includes zero-point entries. Check cold counts against exact actual readings, including 32°F and a fractional reading just above it when available.
3. Run `/yeti me` as two different local members. Each should see only his own personal results. Verify an accessible View entry link opens the corresponding saved summary.
4. Select an older locked season using `season:<selector>`, an empty/upcoming season explicitly, and an invalid selector. Verify clear context or guidance; reporting must not create seasons or entries.
5. If a report spans pages, navigate Next/Previous and confirm row ranges and shared tie ranks. Refresh after a deliberate correction; it should show new totals. Old Share actions must require review of a new snapshot.
6. Deliberately click Share on a selected page. Confirm one new channel message with the reviewed timestamp/page range/metrics and no navigation or Share controls. Click the same Share action again; it should report success without another post.
7. Run a report in the app DM. Confirm Share is absent. Verify no shared-channel or inaccessible destination can be selected through a report.
8. During a deliberately initiated scoring update, confirm the old complete generation is labeled and Share is absent; after publication, refresh to see the new generation. Do not start a recalculation just for this check unless you intend that configuration change.
