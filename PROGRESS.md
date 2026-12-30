# Current handoff

- Shared **Add entry** on App Home opens manual entry or an official Backblast search for eligible members. Posted, active, public unscheduled Backblasts require a local workout time. This time remains available to refreshes while the official record has no start time.
- Admins set **Points to complete the challenge** in season details. The default is 40, including existing records with no stored threshold. Reports and scoring previews use the selected season’s threshold. Threshold-only updates preserve entry points and audit history. Locked seasons are read-only until reopened.
- Verification base is main at `35bd8b7`. The signed Slack fixture covers manual entry and scheduled/unscheduled attachment. Integration coverage verifies threshold edits, report refresh, and lock/unlock behavior.
- Full `npm run check` passed with an isolated Docker MongoDB 8.0.30 replica set. See `/private/tmp/yeti-entry-season-check.log`. Coverage is 96.64% of lines and 89.94% of branches. Only this handoff changed after the checked code.
- Slack staging acceptance remains pending. The #81 rollback rehearsal restored the current private image without restarting staging MongoDB. Production remains on hold.
