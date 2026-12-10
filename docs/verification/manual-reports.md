# Manual competition reports — #26

## Behavior

Use `/yeti leaderboard`, `/yeti aos`, `/yeti ao <AO name>`, `/yeti cold`, or `/yeti me`. Add `season:<selector>` for an explicit configured season. Cold counts optionally accept `ao:<AO-name-with-hyphens>`; AO results accept a full name, local AO ID, or channel ID. Invalid or ambiguous selectors never silently switch scope. `/yeti help` lists the commands.

Results are ephemeral and available to active local members after setup, even with automatic capture disabled or the selected season locked. The compact layout has a bold Yeti Man/region title, Slack mentions and score rows, season label and local “As of” time. It hides technical IDs, selectors, generations, policy revisions and patch wording. The regular leaderboard and personal score display a green Slack check at 40 points.

PAX leaderboards show the top 20 members with at least one point in scope. **Show All** expands that same snapshot to the complete positive-point list with no leaderboard pagination. All AO standings appear immediately, including configured AOs with zero points. AO-specific PAX rows retain the AO total and AO/total point comparison. Cold counts still use exact actual readings at or below 32°F, independent of scoring and rounding. Personal score is brief; **Show entries** reveals history, including zero-point entries, without visible entry IDs. History alone retains Next/Previous. Full lists are packed into Slack sections; a platform-size failure is explicit rather than silently omitting members.

Each report links the other four report commands in its footer. Snapshots expire after 15 minutes. Refresh explicitly generates a new snapshot for the original query/season/channel and retains the expanded selection. Corrections, archive/restore fences and scoring publication invalidate old pages. Pending scoring has a short warning and cannot be shared. The presentation update also makes earlier verbose snapshots require Refresh before sharing.

Share appears only for a verified writable local public invoking channel where the member and app have access. It queues exactly the reviewed Top 20, Show All or personal-history selection and its timestamp. Access/freshness checks, operation deduplication and unknown-send quarantine are unchanged. Shared Top 20 messages also offer Show All: an eligible member gets fresh full results privately, pinned to that report's season/AO and carrying a new “As of” time. The public historical post remains unchanged. The button requires a confirmed original channel/timestamp and current local access; its query link survives short-lived private-view expiry. Slack handles are actual mentions as requested. Report metrics use accepted ledger snapshots; existing setup validation may consult the F3 Nation App directory, but no upstream Backblast/weather/attendance facts are fetched or written by reporting.

## Automated evidence

- Pure rules cover points/days/attendance, deduplicated PAX, 39/40/41 patch boundaries, AO/regional comparison, competition ties, exact fractional cold thresholds, personal identity and command validation.
- Real-Mongo tests cover actor-bound opaque pages, TTL checks, refresh after mutation, label consistency, tenant/freshness guards, durable repeated Share and unknown-send quarantine. Existing consistent-read tests exercise concurrent snapshots, published-generation transitions and stale receipts.
- Signed local HTTP smoke uses synthetic Slack/F3 endpoints and isolated MongoDB. It verifies private responses, acknowledgements within three seconds, all five commands, explicit/unknown seasons, personal spoof denial, DM Share suppression and one exact public page despite repeated clicks.
- Public unauthenticated Slack validation checks private/shared reports, history links, full pages, empty and pending-scoring layouts. It sends no workspace messages.

## Deliberate staging checks

Use `f3slackapptesters.slack.com`; preserve its data and current settings. These checks deliberately share real staging competition data only when you select Share.

1. Run all five reports in a local app-invited channel. Verify short bold titles, score rows with Slack handles, a readable season label and an “As of” time in the configured timezone. No user/entry IDs, UUIDs, policy revisions, long selectors or patch wording should appear.
2. Compare known scores with saved entries. At 39 points the regular leaderboard/personal score has no check; at 40 or more it has a green check. AO and cold results do not add completion checks. Cold counts still mean entries at ≤32°F, including multiple qualifying entries on one day.
3. With more than 20 positive-point PAX, confirm the default shows Top 20 and Show All reveals the complete list with no Next/Previous. Zero-point-only members do not appear in PAX standings. AO standings show every configured AO immediately, including zero-point AOs, with no Show All.
4. Run `/yeti me` as two members. Each initially sees only his own score. Show entries reveals his own history with readable AO/date/time/temperature/points and links, including zero-point entries, without entry IDs. Only history may use Next/Previous.
5. Confirm each footer lists the four other report commands and omits the current command. Verify AO results keep the full AO total and AO/total point comparison.
6. Deliberately Share a Top 20 result, then separately review and Share Show All. Each post must match its reviewed selection and “As of” time. Repeated Share on the same selection must not post again. On a shared Top 20 result, click Show All as another eligible local member: only that person should see fresh full results, and the shared channel message must stay unchanged. No report controls appear on the shared copy.
7. After a deliberate correction, old views must require Refresh. Refresh on an expanded list keeps it expanded with new data. A view opened before the presentation update must also require Refresh before sharing. App DM reports have no Share.
8. If deliberately testing a scoring update, confirm the short pending warning and disabled Share until publication; Refresh afterward shows current scores. Do not change configuration solely for this check unless intended.
