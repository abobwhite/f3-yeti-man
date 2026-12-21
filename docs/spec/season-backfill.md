# Optional season backfill (#122)

The final setup review can select one unlocked season for a one-time import. Leave the field blank to decline. Save the choice with setup and freeze the upper bound at confirmation. Read scheduled, posted workouts for the configured AOs in the linked region. The workout date and original Backblast post must fall inside the selected window. Downrange remains manual.

Use the current regional connection, official origin, actual attendance, and verified local identities. Reuse the ledger’s official-instance binding, receipts, archive protection, and scoring/season fences. Backfill creates entries only. Save score and audit records without scheduling historical Slack summaries. Completed setup is available while the import runs.

Admin Home shows one progress and results panel. Missing weather is a normal pending state. The admin can open a form with several workout rows identified by AO, date, and time, enter any subset of temperatures, and submit them together. Confirm each addition in the F3 Nation App before accepting a Yeti snapshot. When an authoritative reading arrives, use that reading. Report unresolved attendance separately and retry outstanding items without recomputing accepted work.

Persist the scan cursor, item state, and weather save operation before the corresponding external work. Recover uncertain writes through the existing read-back path. Track review reasons privately without showing raw API responses or identities. Starting setup without a selection or canceling the review must leave the import idle.

## Staging acceptance

Use the F3 Slack App Testers workspace with its staging F3 Nation App connection. Start setup with a fresh Yeti installation and database so the one-time choice is available. Use a separate disposable installation when testing the decline and cancel paths.

1. Confirm setup with a started, unlocked season selected. Check that Home shows the backfill panel and that standings include an eligible in-region Backblast with captured weather. Check that no historical messages or thread replies appear in Slack.
2. Open **Enter temperatures** and identify two missing readings by AO, date, and 24-hour workout time. Enter both, leave another row blank, and save. Check the F3 Nation App records and Yeti scores. The blank row should still be available.
3. Check that a Backblast with incomplete or unresolved attendance appears under **Review workouts**. Fix the attendance or Slack identity link, then select **Retry**. Check that the workout imports once and scores already accepted stay the same.
4. Verify that an unposted workout, a workout outside the setup window, and a foreign downrange workout do not import. Downrange entries can still be added through the manual flow.
5. Leave the backfill selection blank in a separate setup, and cancel another setup before confirming. Neither action should start an import.
