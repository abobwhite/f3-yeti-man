# f3-yeti-man
An app to support tracking F3 Yeti Man data and ways to read/write it - initially via a Slack app

For scoped implementation work, start with [repository guidance](AGENTS.md), the [selective spec index](SPEC_INDEX.md) and the [current handoff](PROGRESS.md). The [Codex workflow](docs/codex-workflow.md) covers chat boundaries, cache-aware context and targeted verification.

## Bolt HTTP starter

This minimal TypeScript entrypoint is adapted from the [official non-AI Bolt starter](https://github.com/slack-samples/bolt-js-starter-template). The Slack CLI scaffold was created in a temporary directory and only the app-specific starter files were brought into this repository.

Tested locally with Node.js 26.13.1, npm 12.2.3, Slack CLI 4.14.0, TypeScript 7.0.2, Biome 2.6.9, `@slack/bolt` 5.1.0 and `dotenv` 18.0.9. The exact dependency tree is in `package-lock.json`.

1. Use an isolated Slack developer workspace and configure a Slack app from `manifest.json`. Replace every `https://example.com` URL, including the OAuth redirect URL, with the public HTTPS URL for this service before creating or updating an app. Slack events and interactivity use Bolt's `/slack/events` route. The Home tab provides admin setup. `/yeti` and `/yeti log` open private manual entry forms after setup is complete; saved summaries offer Modify. Use `/yeti edit <entry ID>` from a non-AO channel to correct an entry's AO. Entry IDs appear on saved summaries. Save commits through the ledger before public summaries update; Cancel discards only the private edits. Automatic Backblast ingestion and report delivery are later feature tasks.
2. Copy `.env.example` to `.env` and fill in the signing secret, OAuth client ID/secret, app ID, and token encryption key ring from that development app. Keep `.env` untracked. There is no global bot token: each workspace supplies its own token through OAuth. No app token is needed because this starter uses HTTP rather than Socket Mode.
3. Run `npm ci`, then `npm run dev` for a temporary local MongoDB replica set, or `npm run dev:docker-db` for a Docker replica set with a persistent development volume. Both run the TypeScript source in Node 26 watch mode. The app listens on `PORT` (default 3000); check `http://localhost:3000/health/live` for HTTP 200.

An isolated Slack installation and a reachable HTTPS endpoint are required for an end-to-end Slack smoke test. The placeholder manifest URLs are intentionally not a deployable endpoint.

## Admin configuration

The app Home tab opens a guided Region → AOs → Seasons → Scoring → Integrations → Review wizard. New setup searches and selects an F3 Nation region. Workout AOs (active regional organizations associated with active public first-F events) and recurring schedules are read from F3 Nation; confirm a public Slack channel for every active AO and the competition timezone (Central Time is suggested). AO channel metadata can prefill suggestions, but normal workspace/access checks still apply. An AO without a recurring schedule requires an explicit entry time. Names and schedules are read-only in linked setups. Seasons use labels and date pickers; scoring uses editable three-column ranges with add/remove controls. Automatic Backblast replies use an On/Off button, with a user picker for the F3 Nation app account when enabled.

Existing manually configured installations remain usable, including the local development seed. Use **Link F3 Nation region** on the Region step to link explicitly; **Keep existing AO identity** preserves a historical AO/channel when mapping it. Linking an already linked installation to another region requires a separately reviewed migration. Current configuration stores links/mappings, while immutable audits retain reviewed facts; directory data has a disposable 60-second cache. New upstream AOs require mapping before capture resumes. Directory errors block linked setup/capture visibly.

Back and Next retain private draft changes. Cancel leaves saved settings unchanged. Confirm queues a durable save and closes the modal; App Home shows the outcome and offers Continue draft after a validation failure. Regional settings and all season changes commit together. Admins can reopen configuration after setup. Unused unlocked seasons can be removed; seasons with entries or locks are protected. Legacy removed AOs remain inactive in recorded history and can be restored. Linked AO membership and schedules follow F3 Nation. Admins may choose any local public channel for an AO; no naming prefix is required. The app must belong to every supported channel. If invitations are missing, setup names the affected channels and keeps the draft for retry after the app is invited.

Once any entries exist, scoring and timezone are read-only, and existing AO channel mappings cannot be relocated through this wizard. Legacy names/schedules and other eligible settings remain editable; linked names/schedules are managed in F3 Nation. Reviewed scoring recalculation remains a planned follow-up. See the [configuration wizard verification guide](docs/verification/admin-wizard.md) for controls, safeguards and tests.

## Workspace OAuth and token keys

Configure Slack OAuth v2 with an allowed redirect URL of `https://<your-host>/slack/oauth_redirect`, then open `https://<your-host>/slack/install` to install into each workspace. The Express receiver verifies OAuth state, and MongoDB consumes it once within ten minutes. The app accepts individual workspace installs only, checks the Slack app ID and required bot scopes, and stores each workspace's bot token encrypted under its team ID. Reinstall replaces installation credentials while leaving other tenant records intact. `app_uninstalled` and bot `tokens_revoked` events deactivate the matching installation and remove its stored token; retain competition history separately.

Supply `TOKEN_ENCRYPTION_KEYS_JSON` through your deployment secret manager as a JSON object such as `{"current":"v1","keys":{"v1":"<base64-encoded 32-byte key>"}}`. Keep the key ring in external secret backups with access restricted to operators: a database backup alone cannot recover encrypted tokens. To rotate, add a new key ID and key while retaining old entries, set `current` to the new ID, and redeploy. New installs and reinstalls use the new key; existing installations still require their old keys until a reviewed re-encryption or reinstall is complete. Never remove an old key while any stored token references it. Never commit the key ring or copy it into MongoDB.

## Verification

GitHub Actions runs the **Full checks** job (`npm run check`) and **Docker integration** job (`npm run test:integration:docker`) on every pull request and push to `main`. Both use Ubuntu 22.04 (compatible with the pinned MongoDB 8.0.30 kernel requirements), Node.js 26.13.1, locked npm dependencies and isolated MongoDB replica sets; no Slack credentials are needed. New PR commits cancel stale PR builds, while each main push runs independently. The workflow can also be started manually after it lands on `main`.

Run `npm run check` for typecheck, read-only Biome lint/format checks, production build, unit tests, coverage, and memory replica set integration tests. Run `npm run test:integration:docker` for the same integration assertions against Docker. `npm run format` applies Biome fixes intentionally. Unit tests make no network requests. Integration tests bind loopback ports, use a mock Slack API, and create a unique database per test. Their cleanup drops only that generated database. The harness rejects production mode, configured database names, remote MongoDB URIs, and credentials.

## MongoDB modes

`npm run dev` downloads and caches MongoDB 8.0.30 on first use, then starts a one member `MongoMemoryReplSet` with WiredTiger. It stops when the development app exits. Set `MONGOMS_DOWNLOAD_DIR` to choose a binary cache directory, or `MONGOMS_SYSTEM_BINARY` to use an already installed compatible `mongod` when offline. Keep the binary version at 8.0.30; see `MONGOD_VERSION` in `src/modules/workspace-foundation/database.ts`. The first online run can populate the cache for later offline use.

`npm run dev:docker-db` starts `mongo:8.0.30` via `compose.yaml`. Docker stores data in the named `mongo-dev-data` volume. After stopping the app, run `docker compose down` to stop/remove the container and network while retaining the volume; avoid `--volumes` if you want to keep development data. Use `docker compose up -d --wait mongo` to resume it. The Docker URI is `mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true`.

### Seed local app configuration

Copy `config/dev-seed.example.json` to `.dev-seed.json` (ignored by git), replace the workspace and public AO channel IDs with your sandbox IDs, then run:

```sh
npm run dev -- --seed
# Or retain the installation and configured data between runs:
npm run dev:docker-db -- --seed
# A separate profile for a particular test run:
npm run dev -- --seed .dev-seed.scoring.json
```

Alternatively set `DEV_SEED_FILE=.dev-seed.json` in your ignored `.env`. Without a profile, development startup behaves as before. Seeding is rejected in production, external database mode, or for a non-loopback MongoDB target.

The default example has two AOs mapped to your workspace's `#general` and `#random` channel IDs. General AO has Monday 05:15 and Wednesday 05:30 (two workouts/week); Random AO has Tuesday 05:30, Thursday 06:30 and Friday 05:15 (three workouts/week). When a profile omits schedules, the first AO gets the two-workout schedule and subsequent AOs get the three-workout schedule. Custom schedules remain supported. Channel IDs preserve identity if a channel has been renamed; channels are never created, renamed or joined automatically.

A custom minimal profile needs `teamId` and at least one AO's `name` and `channelId`. Other defaults are region name “Yeti Man sandbox”, `America/Chicago`, the six standard scoring bands, automatic Backblast replies **OFF**, and an open `sandbox` season spanning 90 days before/after startup's region-local date. This keeps a fresh memory run usable without editing dates each time. IDs are real Slack IDs, not channel names; Slack Connect/private/unavailable channels are rejected and the bot must already be invited.

For seeded sandbox smoke tests, use the configured weekdays/times rather than assuming daily 05:30 workouts. Both default channels are AOs; non-AO capture tests need a different verified unconfigured channel.

You can override `regionName`, `timezone`, AO `aoId`/`active`/`schedule`, `scoringBands`, `automaticBackblastRepliesEnabled`, `trustedF3BotUserId`, and `seasons`. A schedule maps `sun`…`sat` to arrays of `HH:mm` times. Explicit seasons each require `selector`, `label`, `startDate` and `endDate` (inclusive ISO dates); they inherit the region timezone and start open. For example:

```json
{
  "teamId": "T_REPLACE_WITH_SANDBOX_TEAM_ID",
  "aos": [{
    "name": "Sandbox AO",
    "channelId": "C_REPLACE_WITH_SANDBOX_CHANNEL_ID",
    "schedule": { "mon": ["05:31", "06:17"], "wed": ["05:30"] }
  }],
  "scoringBands": [{ "minF": -40, "maxF": 120, "points": 4 }],
  "seasons": [{ "selector": "test-winter", "label": "Test winter", "startDate": "2026-11-01", "endDate": "2027-03-01" }]
}
```

Replace the placeholder IDs here too. Leave replies OFF for manual/scoring tests; enabling them requires the real verified local F3 bot identity. The installer is the default seed actor and receives the normal initial explicit app-admin designation. Optional `adminUserId` selects another already-authorized current app admin; it does not grant permissions. Extra designated admins remain managed through Home.

Startup seeds an already installed workspace, or logs `waiting-for-installation` and automatically tries after normal successful OAuth installation. Install through `/slack/install` as a Slack workspace owner/admin, invite the app to the selected AO channels, then reopen Home. No fake installation, token, entry, summary or Slack membership is created. For automated local validation, `tests/integration/workspace-foundation/dev-seed-http.test.ts` demonstrates the same profile-driven startup with isolated OAuth/fake Slack and checks that private capture works without configuration clicks.

Configuration, initial scoring policy, seasons and their normal audits commit in one transaction. Watch restarts/repeated installations preserve any existing configuration, season catalog or entry history; changing a profile is **not** an update/reset command. Use normal admin controls for subsequent changes, or a separately named fresh local database when you intentionally want a new run. A channel/admin validation failure leaves setup unchanged and logs guidance; fix the profile/invitations and restart to retry. Invalid or oversized (>1 MB) profiles fail startup without echoing their contents. Never put tokens or other credentials in the profile.

Production uses an externally managed MongoDB deployment: set `NODE_ENV=production`, `DEV_DB_MODE=external`, `MONGODB_URI`, `MONGODB_DATABASE`, the Slack OAuth credentials and the externally managed encryption key ring; run `npm run build`, then `npm start`. Production startup rejects memory and Docker modes and checks the MongoDB connection before the HTTP server starts.

`npm run test:coverage` includes application TypeScript and fails if any source file is absent from its report or if aggregate coverage falls below 90% of lines or 85% of branches. The report names scoring, security, and lock invariant suites while those feature implementations are pending. `npm run test:module -- workspace-foundation` runs unit and integration tests for one approved module; the other approved IDs are `entry-ledger`, `entry-capture`, `f3-ingestion`, and `reporting`. Unknown IDs and modules without tests fail.

`npm run test:local` exercises the running app locally with signed HTTP requests, real isolated MongoDB and a loopback Slack API fixture; no Slack installation or public endpoint is needed. `npm run test:slack -- --workspace sandbox` is the separate, interactive opt-in live harness. It verifies sandbox identity and resulting summaries, records redacted evidence and refuses missing prerequisites instead of skipping. See the [manual-entry verification and HTTPS tunnel guide](docs/verification/manual-entry.md) for ngrok/Cloudflare options and setup. Live Slack tests are never part of `npm run check` or unattended CI.

Entry time menus offer quarter-hour choices and precise typed times. Configure the Slack app’s Interactivity & Shortcuts → Select Menus → Options Load URL to the same public `/slack/events` URL as Interactivity. Saved summaries use MM-DD-YYYY and region-local audit timestamps; a saved summary refreshes on its next successful Modify.

F3 Nation directory reads use the required `Client: f3-yeti-man` header. Set optional server-side `F3_NATION_APP_KEY` in `.env` for AO channel metadata and event/attendance access; public region searches and schedules send no key. The read-only event adapter supports exact or unambiguous scoped instance lookup and actual attendance/Q candidates, but is not yet connected to automatic Slack capture. The published API documents no webhook. Trusted Slack notifications remain the planned trigger; F3-to-Slack user identity linking is deferred. See [the integration contract](docs/spec/f3-nation-integration.md).
