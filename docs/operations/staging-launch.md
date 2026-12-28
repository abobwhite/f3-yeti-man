# DigitalOcean Droplet launch plan

[#81](https://github.com/abobwhite/f3-yeti-man/issues/81) covers the first hosted launch. Use separate DigitalOcean Droplets for staging and production. Each runs Yeti Man, MongoDB, and an HTTPS reverse proxy with Docker Compose. The existing local Compose setup is the starting point for the host configuration.

| | Staging | Production |
|---|---|---|
| Starting size | 1 GiB Basic Droplet, $6/month | 2 GiB Basic Droplet, $12/month |
| MongoDB | Single-member replica set, `f3_yeti_staging` | Single-member replica set, `f3_yeti_production` |
| Backups | Disabled by default | Daily encrypted MongoDB backups to private Spaces Cold Storage, retained 30 days |
| Integrations | F3 Slack App Testers and staging F3 Nation App | Production Slack installation and production F3 Nation App |

Run MongoDB on each host’s built-in disk with a persistent Docker volume. Use separate database users, HTTPS origins, Slack apps, F3 Nation App connections, encryption key rings and deployment credentials. Expose HTTPS through the reverse proxy and keep MongoDB inside the Compose network. Confirm budget, the DigitalOcean team/project, host region, and operator contacts before provisioning. Start with NYC3 if the project has capacity. Verify memory, free disk, and live and readiness endpoints during an import before accepting the chosen sizes.

The baseline is **$18/month for both Droplets**, plus production backup storage and any retrieval or transfer fees. For example, 10 GiB retained in Spaces Cold Storage at $0.007/GiB-month adds about $0.07/month. Daily full-Droplet backups are outside this plan. [Droplet pricing](https://www.digitalocean.com/pricing/droplets) · [Spaces pricing](https://docs.digitalocean.com/products/spaces/details/pricing/)

## Shared host configuration

Use one versioned Compose definition and one deployment script for both hosts. Pin the same app image digest, MongoDB version, reverse proxy version and host OS release. Use the same service layout, MongoDB replica-set setup, network restrictions, volume layout, health checks, restart and shutdown behavior, and rollback procedure. Apply configuration and component upgrades to staging first and verify them before applying them to production.

Use the same configuration schema on both hosts. Host-specific values cover resource sizing, environment and resource identities, domain and credentials, the matching F3 Nation App endpoint, and backup enablement and storage. The release approvals differ by environment. An automatic staging deploy and an explicit production promotion invoke the same deployment script with the same tested digest. Verify both environment configurations against the shared schema before deployment.

## Checked releases and Slack cutover

1. Build once from a passing CI push to current main and publish the Linux AMD64 image to `ghcr.io/abobwhite/f3-yeti-man`. Deploy staging automatically by digest after those checks. On each host, pull the digest and replace the app container while retaining MongoDB and its volume. Verify the exact revision through `/health/ready` and retain the previous known-good digest. Use separately scoped SSH credentials, pinned host keys and serialized deployments per host.
2. Keep deployment identities and secrets scoped to the matching GitHub environment and host. Supply a private registry pull credential if required. Record the staging commit, digest, originating CI run, host identity and observed readiness. Promote the same staging-tested digest to production by explicit operator action after checking the staging receipt and current readiness.
3. For F3 Slack App Testers, record the existing ngrok callback URLs. Pause the old Yeti process, then route Events, Interactivity, Options Load and the slash command to the staging host’s `/slack/events`. Add the hosted `/slack/oauth_redirect` and install through `/slack/install`. Use a fresh staging database and the staging regional editor key. Validate the [Slack smoke flow](../verification/manual-entry.md) and [linked-entry refresh](../spec/season-backfill.md#synchronization-acceptance).
4. Rehearse application rollback in staging by redeploying the known-good app digest and checking its readiness against the same database. To reverse the Slack cutover itself, pause the hosted process before restoring the original callbacks and resuming the ngrok process.

Droplet Compose files and the publish/deploy workflow changes are implementation work before host activation. The existing App Platform jobs require an App Platform app ID and cannot deploy this topology.

## Backup configuration

Use one backup job for both hosts with a host-local `MONGODB_BACKUP_ENABLED` setting. Set it to `false` on staging and `true` on production. With backups disabled, the staging host can start without backup credentials and schedules no dumps or uploads.

To opt in later, configure a private staging Spaces Cold Storage bucket, a scoped staging upload credential, and the staging encryption recipient. Apply the same 30-day retention policy to that bucket. Set `MONGODB_BACKUP_ENABLED=true` and reapply the backup service configuration. This requires no Yeti Man image rebuild or database migration. Keep the staging bucket, credentials, and recovery key separate from production.

When backups are enabled, validate the required settings before scheduling the job. Verify one upload and a restore into an isolated staging database before relying on the schedule. Setting the flag back to `false` stops future backups. Existing objects expire under the bucket’s retention policy.

## Production backup and restore

1. Create a private **Spaces Cold Storage** bucket in the DigitalOcean control panel. Confirm its endpoint and scoped upload access. Keep recovery access separate. Put backup objects under a dedicated production prefix and apply expiration at 30 days. Verify that objects remain available through the Cold Storage minimum retention period. [Create a Spaces bucket](https://docs.digitalocean.com/products/spaces/how-to/create/) · [Lifecycle rules](https://docs.digitalocean.com/products/spaces/how-to/configure-lifecycle-rules/)
2. Schedule a daily MongoDB-aware backup on the production Droplet using the replica set. Use a full dump with oplog capture for consistency across writes, and test restoring that format with oplog replay. Compress and encrypt the archive before upload. Use a new timestamped object key per successful backup. Keep the decryption key, Yeti token encryption key ring, and host secrets in the operator’s recovery store independent of the Droplet. [MongoDB backup methods](https://www.mongodb.com/docs/manual/core/backups/)
3. Alert the operator when a backup fails or the latest verified recoverable point is older than 24 hours. Record the backup time, object key and integrity check. Before enabling production, restore a backup to an isolated MongoDB replica set and verify transactions, indexes, tenant boundaries, locked seasons and scores with dispatch disabled. Reconcile revoked credentials before resuming dispatch. Measure data loss and service recovery against the existing targets of **24 hours** and **one business day**.
4. On host loss, recreate the production Droplet from reviewed host configuration, recover secrets, restore MongoDB with dispatch paused and start the recorded image digest. Verify readiness and tenant state before reactivating Slack delivery. Roll back an app-only regression by changing the image digest while keeping the current database.

Approval of this plan covers the topology. Creating billable resources, switching Slack callbacks, and promoting production have their own operator decisions.
