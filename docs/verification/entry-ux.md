# Entry editor and summary UX verification

Scope: [#91](https://github.com/abobwhite/f3-yeti-man/issues/91) and [#93](https://github.com/abobwhite/f3-yeti-man/issues/93). [#92's platform investigation](../entry-save-navigation-investigation.md) records the approved immediate-close direction for implementation after #91 review; this batch preserves the current success flow.

## Live prerequisites and current evidence

On December 2, 2026 the existing local development endpoint responded to its health check and its local database contained an active sandbox installation, but no saved region configuration. The visible sandbox Home also reported incomplete setup. The user confirmed they cannot configure this sandbox now and are arranging a separate F3 workspace with real region/AO data. No configuration, credentials, tunnel, or competition records were changed to bypass this prerequisite. Live duplicate-and-correct and disclosure validation remain pending; automated signed HTTP fixtures are not live Slack evidence.

Use the normal configuration flow with official F3 Nation region/AO IDs and verified public channel mappings. Verify the chosen origin is unconfigured before treating it as a non-AO channel. Keep all writes within the designated sandbox, use a past date within an open test season, and preserve existing records. See the [manual-entry harness](manual-entry.md) for isolation, actor and evidence requirements.

December 3 update: the user designated `f3slackapptesters.slack.com` as the staging test workspace. Local development now selects the staging F3 API through `F3_NATION_BASE_URL`, paired with its server-side `F3_NATION_APP_KEY`. OAuth installation, official staging-region selection and verified channel mappings still precede live acceptance; no completed staging UI checks are claimed here.

## Required live scenarios

1. From a configured AO channel, save a synthetic entry with known temperature and PAX. Verify the compact bold heading, AO/date/HH:mm, Temperature and linked bold PAX in that order. Audit metadata starts hidden. Confirm the actual entry has committed before recording Save as passed.
2. Expand More details. Verify creator, modifier and Entry ID against actual data; audit dates use MM-DD-YYYY @ HH:mm:ss in the displayed regional timezone. Collapse and repeat. Modify stays usable while the entry is open. The button updates the same public message, so disclosure state is shared across viewers. Check the message in a second client to confirm this behavior.
3. Attempt a new Save for that same AO/date/time with a distinct temperature, roster and any applicable DST offset. Verify the red error alert contains actionable duplicate guidance and the existing-summary link. Check every proposed field remains in the actor-private editor. Public attendance and credit must remain unchanged.
4. Correct the duplicate draft to a verified unused workout time and resubmit. Verify one new committed entry/summary with the corrected reference and retained temperature/roster, and no mutation to the original entry. Record exact counts privately; keep identifiers/rosters out of committed evidence.
5. Repeat from an explicitly unconfigured origin, selecting the configured AO. Confirm publication only in the selected AO channel. Exercise Modify validation and Cancel; committed values must stay unchanged after Cancel. The confirmed-success screen remains the existing baseline until #92's approved alternative is implemented after #91 review.
6. Repeat disclosure and duplicate recovery in Slack desktop, web and mobile. Capture each client/result separately. A narrow desktop browser viewport is not evidence of the native mobile client. Inspect locked/archived summaries for read-only state and retained disclosure without Modify.

The pending modal provides Check save result for a delayed result. If the first remote view update has an uncertain outcome, the recovery notice retains the proposal and gives `/yeti resume <draft ID>` after closing the old modal. Resume opens a fresh private view with mandatory current-state review; an old in-flight update cannot replace that new view. Verify a foreign actor cannot recover the draft. Keep draft IDs private.

Public message updates use the existing uncertainty quarantine: an expired remote send cannot be taken over while the original update might still arrive. A confirmed late response releases its own lease for a fresh render; an unknown outcome or process death remains quarantined for operational reconciliation. Unsent summary jobs wait without exhausting retries. This favors canonical-message safety over automatic recovery from an unknowable Slack outcome; no external message compare-and-swap guarantee is claimed.

Use synthetic upstream fixtures and real isolated MongoDB tests for repeatable concurrency, authorization, publication, scoring and lock assertions. Never change live scoring/season settings or restart/reset the sandbox merely to produce a passing visual check.
