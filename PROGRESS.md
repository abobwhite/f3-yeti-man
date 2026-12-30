# Current handoff

- Shared **Add entry** on App Home opens manual entry or an official Backblast search for eligible members. Posted, active, public unscheduled Backblasts require a local workout time. This time remains available to refreshes while the official record has no start time.
- Admins set **Points to complete the challenge** in season details. The default is 40, including existing records with no stored threshold. Reports and scoring previews use the selected season’s threshold. Threshold-only updates preserve entry points and audit history. Locked seasons are read-only until reopened.
- Verification base is main at `35bd8b7`. The signed Slack fixture covers manual entry and scheduled/unscheduled attachment. Integration coverage verifies threshold edits, report refresh, and lock/unlock behavior.
- Full `npm run check` passed with an isolated Docker MongoDB 8.0.30 replica set. See `/private/tmp/yeti-entry-season-check.log`. Coverage is 96.64% of lines and 89.94% of branches. Only this handoff changed after the checked code.
- Slack staging acceptance remains pending. The #81 rollback rehearsal restored the current private image without restarting staging MongoDB. Production remains on hold.

- Local OAuth follow-up for PR #130 adds the optional `SLACK_OAUTH_REDIRECT_URI` setting. The live ngrok authorization request selected the explicit callback. Slack returned HTTP 200 to ngrok and the local database recorded an active F3 Slack App Testers installation. The full Docker-backed gate passed again after this change. See `/private/tmp/yeti-pr130-oauth-check.log`.

- Dedicated Yeti Man Local follow-up starts from `715017b`. The `dev:slack` launcher uses the private Slack profile, the stable ngrok origin, and persistent MongoDB in the separate `yeti-local` Compose project. Local help uses `/yeti-dev` and fresh setup defaults automatic Backblast capture to Off. Hosted staging stays on `/yeti`.
- Verified the signed Events callback, OAuth installation, Slack command response, App Home, and the Off default in a fresh F3 Slack App Testers setup draft. Both local ngrok and hosted staging readiness passed. Local competition setup and feature acceptance still need review.
- Full `npm run check` passed against an isolated Docker MongoDB replica set. Coverage was 96.68% of lines and 90.15% of branches. See `/private/tmp/yeti-local-full-check.log`. Only this handoff changed after the checked code.

- Fixed the Slack time-picker timeout in the Add entry Backblast form by acknowledging submit-only field actions. Replayed a captured time selection against the running local callback and received HTTP 200 in 179 ms. The signed HTTP regression verifies acknowledgment and the saved 07:15 workout time. Full `npm run check` passed on `bb340be` plus the picker changes (232 integration tests, 96.69% lines, 90.19% branches). See `/private/tmp/yeti-pr130-timepicker-check.log`.

- Diagnosed the local Wet Willy Backblast saves as `no-local-attendees`. Direct Add entry now reports zero eligible linked local attendees during review and checks again before a new save can attempt a weather write. Older attendance failures show the specific reason. The signed Slack fixture verifies no queued save or weather write with zero local attendees and successful attachment after eligible attendance is present.
- Full `npm run check` passed on `4747c9f` plus the attendance fix (232 integration tests, 96.71% lines, 90.19% branches). See `/private/tmp/yeti-pr130-attendance-final-check.log`. Only this handoff changed after the checked code.
