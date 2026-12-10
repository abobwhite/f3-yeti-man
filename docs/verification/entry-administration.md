# Entry administration — staging checks

Use the existing F3 Slack App Testers workspace with a disposable competition entry. Archive affects Yeti Man scoring; it never deletes or changes the F3 Nation App Backblast.

1. As an admin, open Home → Competition entries → Browse entries. Confirm current season, Active and newest workout first. A complete list stays together; Continue list appears only beyond Slack's single-view capacity (80 entry rows plus controls).
2. Select a past season and All seasons. Combine AO and PAX filters; clear one, then Clear AO / PAX. Switch Active / Archived / All and newest / oldest. Confirm the displayed scope and exact matching entries, including historical inactive identities.
3. View an entry and its complete roster. Modify a manual entry, then Cancel: values and public summary must stay unchanged. Reopen Browse entries: filters and order remain. Save a correction, including an AO/date change, and confirm the browser reads committed values; an entry moved outside the filters is absent. Home explains that a saved entry may have moved.
4. For an F3 Nation App entry, confirm Modify temperature uses the existing F3 Nation App correction flow. Attendance and official workout facts remain managed upstream.
5. Archive a disposable entry. Confirm AO/start, credit impact, reason and explicit confirmation. Cancel once, then confirm with a reason. Verify the canonical app summary says Archived with actor/time/reason, leaderboard and personal history exclude it, and Archived/All can still inspect it. A replayed source must not recreate credit.
6. Restore the same entry with a reason. Confirm one restored entry, recovered score and active summary. Repeated clicks must not duplicate credit or audit transitions.
7. Lock the season in its separate settings. Entries stay viewable; Modify, Archive and Restore disappear. An editor or confirmation opened before the lock must fail to change the entry. Repeat with admin access revoked while a browser editor is open.
8. Use a second admin: filters must be independent. An ordinary member must not open the browser or reuse an admin's controls.

Automated evidence covers real MongoDB transactions, duplicate/source identities, rollback, version/role/season/scoring fences, published-score freshness, exact combined filters and equal-time capacity cursors, plus signed HTTP UI and canonical summary delivery. Provider-generated weather staging acceptance remains separately deferred until the F3 Nation App deployment is available.
