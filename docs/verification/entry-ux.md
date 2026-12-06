# Entry editor and summary UX verification

Scope: [#91](https://github.com/abobwhite/f3-yeti-man/issues/91) and [#93](https://github.com/abobwhite/f3-yeti-man/issues/93). [#92's platform investigation](../entry-save-navigation-investigation.md) records the approved immediate-close fallback. The follow-up now closes newly accepted saves and delivers durable private receipts; the December 5 evidence below describes the earlier PR #103 lifecycle, not live acceptance of #92.

## December 5 live staging evidence

The user confirmed normal OAuth installation and completed setup in the designated `f3slackapptesters.slack.com` test workspace. The configured official region/AO mappings and an open test season were checked through App Home and tenant-scoped, read-only local database queries. An unmapped origin was verified against the actual saved channel mappings. Executable revision: `229bedc`; starting checkout: `24e62bd` (later documentation only). The existing app, database, credentials and tunnel were preserved; competition settings, locks and upstream data were not changed.

Authorized UI automation exercised Chrome Slack web in dark mode and the native macOS Slack app in light mode, using only normal slash commands, modal controls and summary actions. A single local human test actor received all synthetic credit; no other PAX were selected. Database snapshots were diagnostic reads only: no direct writes or forged Slack interactions. Identifiers, rosters and detailed snapshots remain in private temporary evidence, outside tracked files.

| Scenario | Observed result |
|---|---|
| Configured-AO manual Save | Passed: committed one synthetic entry/revision before success; compact title, AO/date/time, temperature/points and linked bold PAX rendered in order. Audit details started hidden. |
| Web duplicate and correction | Passed with a recovered availability error: red actionable duplicate alert and existing-entry link; date/time/temperature/PAX/offset retained in editable fields. Original entry and audit were byte-for-byte unchanged. Correcting to an unused time committed exactly one new entry with retained values. A directory-unavailable setup error intervened; Review current settings and retry recovered the same draft. |
| Web Modify conflict and Cancel | Passed: conflicting reference produced a red alert; proposed temperature/reference, saved attendance and offset remained. Cancel added no entry revision and retained committed values. |
| Non-AO-origin Save | Destination passed: selected the configured AO explicitly; summary published only in that AO. Slack showed `/yeti` `operation_timeout` before the loading editor appeared; the eventual editor/save succeeded. Per the user, staging F3 Nation can scale to zero, so recovered cold-start timeouts are environment observations rather than acceptance blockers. |
| Desktop Modify conflict and correction | Passed: native light-mode red alert retained reference, temperature, saved attendance and offset. Correcting back to the entry's own reference committed one Modify revision and updated the existing summary. |
| Desktop/web disclosure | Passed in both directions: collapsing in native Slack updated web, and expanding in web updated native Slack. Same canonical message; Modify remained available. Post-Modify expansion used current temperature/points and actual creator/modifier timestamps formatted `MM-DD-YYYY @ HH:mm:ss` in America/Chicago. |
| Presentation-only invariants | Passed: toggles did not change entries, credit, revisions or canonical-summary count. Final readback: 3 synthetic entries, 4 audit revisions, 3 canonical summaries; 4 successful outbox jobs account for 3 creations plus 1 Modify update. Original entry unchanged; configuration and season dates/lock unchanged. |

Additional observation: the first web Modify click displayed a Slack warning and opened no editor; retry succeeded. The user explained that staging F3 Nation sometimes scales to zero until accessed and asked that these recovered timeouts largely be ignored. Retain the observations, but do not treat recovered cold starts as blockers or claim a measured production-latency result. The user may inspect the three retained synthetic entries; none were deleted to hide the test results.

**User-reported mobile evidence:** the user validated native Slack mobile on the first synthetic entry. This is human-reported evidence; individual substeps were not itemized separately.

**Additional user evidence:** the changed-roster duplicate/correction scenario passed. The user cannot repeat the second-actor check now but reports it previously passed in desktop/web. Locked-season Modify is rejected server-side; however, the user observed stale Modify buttons until More details refreshed the summary. This identified a missing eager refresh at lock commit. The follow-up change queues durable bounded summary refreshes transactionally for lock/unlock; automated HTTP tests verify removal/restoration without disclosure interaction. Live verification of a new lock/unlock transition remains pending; the existing test season was not changed by the agent.

**Still pending:** foreign-actor recovery and archived live summary context; any second-actor scenario not covered by the user's prior validation. No season was locked/archived merely to manufacture visual evidence. Concurrency, scoring, lock and authorization automated fixtures remain separate evidence, not substitutes for these client checks. PR #103 remains draft; no issue closure or merge is authorized by this pass.

Private local evidence: `/tmp/yeti-live-redacted-result.json` summarizes results without identifiers; `/tmp/yeti-live-*.json` snapshots hold detailed tenant-scoped comparisons and must not be committed. Temporary evidence is not a durable backup. This was a live verification/documentation batch, with no executable changes or repeat application gate; the last full gate remains the one recorded in PROGRESS.md.

## Lock/unlock refresh follow-up

The follow-up implementation inserts a durable summary refresh in the same transaction as each lock/unlock. Existing workers expand bounded jobs and reload the latest season state before updating canonical summaries. Automated HTTP checks verify Modify disappears and returns without opening More details; transaction tests verify failed refresh insertion rolls back the season lock and lifecycle audit, with no entry or revision changes.

Final `npm run check` passed: typecheck, lint, build, 208 unit tests, all 333 coverage tests (99.12% lines / 91.99% branches) and 125 standalone integration tests. Earlier attempts encountered local MongoDB stalls/aborted transactions; the final successful run used normal memory fixtures with unchanged assertions and thresholds. See PROGRESS.md for logs and the checked source snapshot. During staging follow-up, the season was open: no locked-season refresh was queued, and entries, revisions and season settings were preserved. A new live lock/unlock transition remains pending.

## Live prerequisites

Use the normal configuration flow with official F3 Nation region/AO IDs and verified public channel mappings. Verify the chosen origin is unconfigured before treating it as a non-AO channel. Keep all writes within the designated test workspace, use a past date within an open test season, and preserve existing records. See the [manual-entry harness](manual-entry.md) for isolation, actor and evidence requirements.

## #91/#93 live scenarios (PR #103 baseline)

1. From a configured AO channel, save a synthetic entry with known temperature and PAX. Verify the compact bold heading, AO/date/HH:mm, Temperature and linked bold PAX in that order. Audit metadata starts hidden. Confirm the actual entry has committed before recording Save as passed.
2. Expand More details. Verify creator, modifier and Entry ID against actual data; audit dates use MM-DD-YYYY @ HH:mm:ss in the displayed regional timezone. Collapse and repeat. Modify stays usable while the entry is open. The button updates the same public message, so disclosure state is shared across viewers. Check the message in a second client to confirm this behavior.
3. Attempt a new Save for that same AO/date/time with a distinct temperature, roster and any applicable DST offset. Verify the red error alert contains actionable duplicate guidance and the existing-summary link. Check every proposed field remains in the actor-private editor. Public attendance and credit must remain unchanged.
4. Correct the duplicate draft to a verified unused workout time and resubmit. Verify one new committed entry/summary with the corrected reference and retained temperature/roster, and no mutation to the original entry. Record exact counts privately; keep identifiers/rosters out of committed evidence.
5. Repeat from an explicitly unconfigured origin, selecting the configured AO. Confirm publication only in the selected AO channel. Exercise Modify validation and Cancel; committed values must stay unchanged after Cancel. PR #103 used the confirmed-success screen; the #92 lifecycle below supersedes that screen for newly accepted saves.
6. Repeat disclosure and duplicate recovery in Slack desktop, web and mobile. Capture each client/result separately. A narrow desktop browser viewport is not evidence of the native mobile client. Inspect locked/archived summaries for read-only state and retained disclosure without Modify.

For operations accepted under the PR #103 lifecycle, the pending modal provides Check save result for a delayed result. If the first remote view update has an uncertain outcome, the recovery notice retains the proposal and gives `/yeti resume <draft ID>` after closing the old modal. Resume opens a fresh private view with mandatory current-state review; an old in-flight update cannot replace that new view. Verify a foreign actor cannot recover the draft. Keep draft IDs private.

Public message updates use the existing uncertainty quarantine: an expired remote send cannot be taken over while the original update might still arrive. A confirmed late response releases its own lease for a fresh render; an unknown outcome or process death remains quarantined for operational reconciliation. Unsent summary jobs wait without exhausting retries. This favors canonical-message safety over automatic recovery from an unknowable Slack outcome; no external message compare-and-swap guarantee is claimed.

Use synthetic upstream fixtures and real isolated MongoDB tests for repeatable concurrency, authorization, publication, scoring and lock assertions. Never change live scoring/season settings or restart/reset the sandbox merely to produce a passing visual check.

## #92 follow-up client checks

After #103 merged, the approved fallback closes manual Save/Modify at durable queue acceptance, before confirmed credit. Verify no success modal or extra Close click; a later actor-private app message links the current canonical summary. Synchronous errors must keep the red editable form open. An asynchronous rejection must send the private recovery command; resume must retain AO/date/time/temperature/PAX/offset and require review. Confirm pending publication is described as committed with summary pending, and that recovery updates the same private message rather than creating another entry.

Repeat from a configured AO and an explicitly unconfigured origin, including an AO relocation through Modify, in desktop/web/mobile. Automatic client navigation is unavailable; the approved fallback requires following the private receipt link. Unknown private-send outcomes remain quarantined; use the recovery command shown before Save to check the retained result. Desktop/web results are recorded below. Native mobile remains pending; earlier #91 mobile validation does not establish #92 acceptance.


### #92 live staging evidence

With explicit user approval, the staging app's Messages tab was enabled and its incoming-message checkbox remained off. It is read-only; OAuth scopes, credentials and tenant configuration were preserved. Normal UI interactions in Chrome web and native macOS Slack exercised the new lifecycle with one local human actor and synthetic credit only for that actor.

| Scenario | Result |
|---|---|
| Configured-AO web Save | Passed: the editor explained queue acceptance versus confirmed credit; Save closed without a success screen or another Close click. A later private receipt said committed and linked the new canonical summary. Following it opened native Slack focused on that exact summary. |
| Native synchronous validation and Modify | Passed: an out-of-range temperature kept the red editable form open and retained the proposal. Correcting it closed the accepted form and produced a private receipt for the same canonical summary; one Modify revision was recorded. |
| Non-AO duplicate rejection and latest-result recovery | Passed: Save closed, then a private rejection receipt explained the duplicate and retained-input recovery. No entry/revision was added by the duplicate. `/yeti resume` without an ID found the actor's latest submission and opened a fresh private form retaining AO/date/time/temperature/PAX/offset, with an existing-entry link and mandatory current review. |
| Corrected non-AO Save | Passed: correcting the retained time and completing Review current settings committed one new entry. The form closed; its private receipt linked the explicitly selected AO, with no public entry posted in the origin channel. Following the link focused the correct native summary. |
| Native AO relocation from a non-AO command | Passed: a normal `/yeti edit` correction retained date/time/temperature/PAX/offset while selecting the other configured AO. Save closed automatically. Its new private receipt resolved the new canonical channel/timestamp, and following it opened that destination with the same Entry ID and preserved disclosure/audit state. |
| Persistence and delivery | Passed: final readback showed 5 entries / 8 revisions / 5 canonical summaries. This batch added 2 synthetic entries, each with one correction. Five private intents were delivered to one actor-private conversation: 4 success receipts and 1 rejection receipt, with distinct operation keys. The original 3 entries and their audit were unchanged. Configuration and season settings were unchanged; normal internal write fences advanced. |

Private readbacks: `/tmp/yeti-save-close-live-before.json`, `/tmp/yeti-save-close-live-duplicate.json`, `/tmp/yeti-save-close-live-final.json`; redacted assertions: `/tmp/yeti-save-close-live-results.json`. Identifiers/rosters are excluded from tracked evidence. Source/test/manifest snapshot: `dfceca884e716e994d92c73f141669e1fbdd7a14dfa5c917295fcc7e4d31f8bb`. Final `npm run check` passed with 211 unit / 128 integration / 339 coverage tests and 99.04% lines / 92.11% branches. Only documentation changed afterward. Earlier App Home directory-unavailable/cold-start observations did not prevent these Save/recovery flows; no season, scoring, mapping or upstream data was changed to force a pass.

Native mobile closure/receipt and recovery remain for human verification. Slow publication, private delivery failures/uncertainty, foreign recovery, replay, scoring/season/version fences and rollback are covered by automated fixtures; no live send failure or lock transition was manufactured. The approved fallback links the entry and requires a user click; automatic Slack-client navigation is not claimed.
