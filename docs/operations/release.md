# Release and recovery operations

Tracks [#81](https://github.com/abobwhite/f3-yeti-man/issues/81). Repository automation is prepared for review. No cloud resources, registry publication, production installation or deployment has been authorized by this PR. #81 remains open until the host, backup, restore, rollback and live acceptance evidence below is recorded.

## Prepared and verified locally

The pinned multi-stage Dockerfile produces a non-root Node 26.13.1 runtime containing compiled code and production dependencies. Its allowlisted build context excludes local profiles, credentials, database files and logs. Linux AMD64 is the production platform; the same Dockerfile supports a native development build. The optional local stack uses `docker compose -f compose.yaml -f compose.app.yaml up --build --wait`, after creating the ignored `.env` with local Slack credentials. Use normal OAuth; no setup bypass or seed overwrite. Stop without deleting volumes.

`/health/live` identifies a running process; `/health/ready` checks startup, draining state and a bounded database ping independently of any workspace setup. Responses contain only coarse state and the checked commit revision, with no tenant IDs, credentials, backlog details or exception text. Database connections are bounded to 20 per process. Readiness fails during SIGTERM/SIGINT; new ingress is rejected, background polls stop and active handlers/accepted HTTP work drain before MongoDB closes. A 25-second hard deadline preserves durable uncertain-send/lease recovery rather than pretending that an interrupted external request was never sent. App Platform gets a 30-second termination grace period.

The isolated `node scripts/container-smoke.mjs <local-image>` creates only a fresh named Docker network and disposable MongoDB/app containers. Synthetic credentials cannot reach Slack. It verifies health, unsigned ingress rejection, non-root/no-source/no-dev-dependency runtime, a clean SIGTERM exit and safe cleanup after an occupied-port startup failure. After quiescing the app, real mongodump/mongorestore copies the synthetic database to a second namespace and compares every collection/document/index, tenant markers and transaction rollback. This is a local recovery rehearsal, not proof of managed-cluster backup availability or production RPO/RTO. The script removes only resources it created. The app smoke runs with a 512 MiB cap; the observed idle usage was about 214 MiB on the local Linux AMD64 run, which is an initial sizing check rather than a representative-load guarantee.

## Activation prerequisites — fill these before approval

| Item | Evidence required |
|---|---|
| Operator | Named deployment/recovery owner and escalation route; business-day/timezone convention and incident communication route |
| Account and billing | Approved DigitalOcean team/project, region, service/database sizes, billing alerts and actual quoted recurring cost |
| Registry | Approved GHCR repository visibility, image retention and provider pull credentials (read-only); keep both current and prior known-good digests pullable |
| Database | External managed MongoDB replica set, authenticated TLS, trusted-source restrictions, database name, least-privilege runtime user and 20-connection budget per replica |
| Secrets | Slack OAuth/signing credentials, app ID, the environment's F3 Nation App API URL/key and recoverable token-encryption key ring in provider secrets; recovery access and rotation ownership |
| Slack and HTTPS | Approved stable domain and environment-specific Slack app; OAuth `/slack/install` and `/slack/oauth_redirect`, `/slack/events` for commands/events/interactivity/options; keep F3 Slack App Testers as the primary acceptance workspace |
| Backups | Provider-observed latest successful backup/recovery point, backup-failure alerts and escalation when recoverable-point age exceeds 24 hours; daily schedule alone is insufficient |
| Quiescing | Approved provider-specific procedure to stop every old HTTP/worker replica before restore cutover; test it on the isolated host |
| Live evidence | Managed-plan transaction/index/tenant/lock tests; readiness and exact deployed revision; passing/failed promotion; application rollback; isolated managed restore and opted-in Slack/mobile/failure acceptance |

Use `deploy/app.example.json` as a review template, not a ready-to-provision spec: replace every `REPLACE_` value, confirm region/sizing against the approved quote and set secrets directly in the provider store. Do not commit the filled spec or export secret-bearing provider responses to logs. It deliberately uses an external database and creates no database resource. Restrict database network access to the app. Configure registry credentials in the provider if images are private; they must remain valid for later restarts.

## Separate staging and production

Use `deploy/staging.app.example.json` for staging and `deploy/app.example.json` for production. They are independent App Platform apps with independent managed MongoDB clusters (not two databases sharing the production cluster). Keep the same database engine/version, transaction/index guarantees, TLS, runtime image, health/shutdown behavior and operational workflow. Use separate cluster users/URIs, database names, Slack apps/OAuth/signing secrets, F3 Nation App keys, token-encryption key rings, HTTPS origins and backup records. Restrict each database to its own app and authorized operators. Never point staging at production data or restore production credentials/data into normal staging.

| Environment | App sizing starting point | Data | F3 Nation App |
|---|---|---|---|
| Staging | One shared 512 MiB web container | Own managed cluster and `f3_yeti_staging` | `https://staging.api.f3nation.com`, staging key; F3 Slack App Testers workspace |
| Production | One fixed shared 1 GiB web container | Own managed cluster and `f3_yeti_production` | `https://api.f3nation.com`, production key; production Slack installation |

The app uses `NODE_ENV=production` in both hosted environments; `DEPLOYMENT_ENVIRONMENT` distinguishes staging from production. Startup rejects a mismatched F3 Nation App origin or missing API key for that environment. Deployment also checks the configured environment, origin, database cluster ID and Slack app ID. These IDs bind approved configuration; operators must independently verify that the secret URI/key actually belongs to the recorded cluster/upstream account. Credentials are opaque and never inspected or copied between environments by promotion.

Cost planning checked December 15: a 512 MiB app is $5/month and entry managed MongoDB starts around $15/month, so persistent isolated staging starts around $20/month before extras. Production's fixed 1 GiB app is $10/month, suggesting around $45/month total before extras. Verify actual quotes and 512 MiB memory needs before approval. Keep staging to one app container, no separate worker, no autoscaling/HA upgrade by default. It retains data and runs while testing; inactivity does not eliminate database charges. See [current app prices](https://docs.digitalocean.com/products/app-platform/details/pricing/) and [MongoDB prices](https://docs.digitalocean.com/products/databases/mongodb/details/pricing/). Existing local development and the running sandbox remain intact until an approved staging cutover; coordinate event URLs/workers to avoid duplicate active installations.

## Staging-first promotion

CI runs the full gate, Docker database integration and the isolated production-container smoke on pull requests and main. The `Staging image` workflow reacts only to a successful CI **push to this repository's current main**. After explicit resource approval, configure GitHub environments named `staging` and `production`, restrict their deployment branches to main, and enable repository flags `STAGING_DEPLOYMENT_ENABLED` / `PRODUCTION_DEPLOYMENT_ENABLED` independently. Both flags are initially unset/disabled.

Each GitHub environment supplies its own `DIGITALOCEAN_TOKEN` secret plus variables `DIGITALOCEAN_APP_ID`, `DATABASE_CLUSTER_ID`, `SLACK_APP_ID`, `APP_BASE_URL`. Tokens should have access only to their intended app. Provider-stored app secrets include that environment's database URI, Slack credentials, encryption key ring and matching F3 Nation App key. No deployment secrets are provided to pull-request jobs. Do not enable another Git/provider/moving-tag autodeploy route. Pause promotion while making provider configuration/secret edits; app-spec updates are not atomic with concurrent console changes.

Staging builds once from the checked revision, publishes a commit-named GHCR image and deploys its exact digest. It preserves the staging app's configured secrets and refuses mismatched environment/cluster/Slack bindings or unexpected source paths. It checks active deployment/digest and readiness revision. After success, it uploads a **public-metadata-only `staged-release` receipt**, retained for 30 days, containing image digest, revision, staging/CI run IDs and staging resource identities. API credentials, key rings and database URIs are never included. An uncertain provider update is not retried blindly; inspect provider history. Repeating an already-active digest/revision verifies readiness and records a successful no-op without another provider update.

After staging verification, explicitly run **Promote staging to production** from main and supply the successful `Staging image` run ID. This manual dispatch is the production release approval. It downloads that receipt from this repository, verifies both the successful trusted staging workflow and successful main-push CI run, confirms staging still serves that tested revision, and rejects reused app/cluster/Slack IDs or HTTPS origins. It then promotes the **same digest without rebuilding**, preserving production configuration and data. Production can use a previously checked SHA while main has advanced only if that SHA is still the currently verified staging revision. Expired/missing receipts or staging advancing require a new staging verification; arbitrary image tags/digests cannot bypass staging through this workflow.

Promotion is serialized separately per target. Staging failure cannot trigger production; production has no automatic trigger. A failed/superseded provider deployment or mismatched readiness fails the workflow and requires reviewing provider state. Release receipts retain previous deployment IDs for application-only rollback. Live staging testing, actual provider promotion/rollback and managed restore remain acceptance gates; local tests do not claim them complete.

## Application rollback

Before every promotion, retain the previous known-good deployment ID, full commit SHA, image digest and compatible configuration in the operator's release ledger (no secrets). Provider deployment history is the starting point; do not delete the old image. Rehearse rollback on the authorized isolated test service first.

For a failed deployment, inspect whether App Platform kept the prior deployment live. For an active regression, choose the recorded known-good deployment in App Platform's rollback controls (or update only the service image digest/revision to that recorded artifact), keep source autodeploy disabled and confirm `/health/ready` returns the old expected revision. Pause further automatic promotion while investigating, then re-enable after a reviewed passing fix. Do **not** restore MongoDB as an application rollback. This batch adds no schema migration; future migrations must retain compatibility with the rollback image or get a separate reviewed recovery plan.

## Retention, uninstall and exceptional deletion

Keep completed seasons, active/archived entries, immutable temperature snapshots, revisions, audit, identity/configuration/scoring references indefinitely. Existing TTLs apply only to bounded operational drafts/read snapshots/OAuth state/request receipts, never to competition history. Do not add season-end or uninstall history cleanup. Uninstall removes credential use and disables installation work; it is not a deletion request. Existing installation tests retain this separation.

Exceptional deletion is an operator process, not a Slack command: obtain explicit authorization and verified tenant identity, inventory dependent references and backup copies, export a restricted recovery copy if authorized, review exact tenant-scoped filters and their impact against that authorization, run only in the authorized maintenance window and verify other tenants are unchanged. Record authorization, affected collections, counts, operator/time and backup treatment without exporting secrets. Maintain a separate deletion/revocation ledger outside the restorable database. Any old backup must have those decisions reapplied before returning to service. This runbook does not authorize a deletion or provide a generic destructive script.

## Managed recovery drill and cutover

The targets remain a recovery point no more than 24 hours before simulated loss and restored service within one business day under the agreed operator calendar/timezone. Record incident time, selected recoverable point, drill start, restoration completion and the approved deadline; compare loss against the incident, not restore completion. Provider MongoDB backups currently run daily and are retained seven days. Confirm actual plan behavior and alert routing before launch; see [the provider restore procedure](https://docs.digitalocean.com/products/databases/mongodb/how-to/restore-from-backups/).

1. Obtain explicit approval for a separately billed isolated restore cluster. Select a known backup/recovery point and record its age. Keep the primary cluster and staging data intact.
2. Restore into that **new** cluster. Start no application or external dispatch against the restored credentials. Restrict network access to the drill operator. Save only redacted evidence.
3. With read-only inspection, compare expected tenants, installations/admin mappings, region/AO/season references, entry/attendance totals, exact/rounded temperature snapshots, revisions/audit, locked generations, report definitions/history and all required indexes. Verify transactions, uniqueness, tenant isolation and locks using separately named synthetic drill data; never mutate restored competition facts for a test.
4. Restored credentials can be stale. Before any application uses them, reconcile **every** restored installation with the current external revocation/deletion ledger and current Slack authorization. Unknown/unverified installations remain disabled; reinstall through normal OAuth when needed. Recover encryption keys independently; restoring ciphertext without its key is not recovery. Never assume an old active flag authorizes sending.
5. For an authorized cutover, stop every old HTTP/worker replica and pause writes, record queue/outbox/run state, validate the restored database and switch secrets/connection configuration. Keep dispatch off until credentials and state are reconciled. Let safe expired local leases recover through existing owners/fences; quarantine unknown external sends. Do not blanket-reset leases/jobs, replay already-sent messages or resend schedules beyond season cutoff.
6. Start the known-good image, confirm readiness/revision and authorized tenant reads, then explicitly resume current durable work and approved schedules. Measure restoration time and loss. Fail the release gate if either objective or an invariant is unmet. Record the actual provider/plan, cluster/deployment IDs, counts, timings, operator and follow-up issues without secrets or PAX data in the repository.

Daily backup scheduling and the local round-trip do not satisfy the final managed restore acceptance. Provider-specific alerting/backup age monitoring, operator contacts, current credentials and a real isolated managed drill remain recorded launch gates, not implied successes.


## Implementation references

- [App specification fields](https://docs.digitalocean.com/products/app-platform/reference/app-spec/): health checks, termination grace and image source configuration.
- [Container image deployment](https://docs.digitalocean.com/products/app-platform/how-to/deploy-from-container-images/): Linux AMD64, GHCR organization/repository fields, digest promotion and encrypted registry credentials.
- [App update API contract](https://github.com/digitalocean/openapi/blob/main/specification/resources/apps/apps_update.yml): update an existing app with its spec.
