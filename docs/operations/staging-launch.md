# First hosted staging launch

This is the staging approval plan for [#81](https://github.com/abobwhite/f3-yeti-man/issues/81). The acceptance workspace is **F3 Slack App Testers**, with the staging F3 Nation App. Use the existing test Slack app if its owner approves moving its callbacks from ngrok to App Platform. Prior review of the local app does not authorize creating billed resources or changing callbacks.

| Resource | Proposed selection for approval |
|---|---|
| Account | User-approved DigitalOcean team and project. Confirm the billing contact, launch operator, and recovery contact before provisioning. |
| Web | `f3-yeti-man-staging` in App Platform NYC, one shared 512 MiB container (`apps-s-1vcpu-0.5gb`), $5/month listed. Use its assigned HTTPS origin initially. |
| Database | Separate DigitalOcean Managed MongoDB 8 cluster in NYC3, with `f3_yeti_staging` and a dedicated runtime user. Quote the entry plan ($15/month listed) and verify that it supports the app’s replica-set transactions before approving that plan. If it cannot, obtain a revised quote and approval. |
| Registry | `ghcr.io/abobwhite/f3-yeti-man`. Keep current and rollback digests available. If access is private, configure provider pull access with a read-only registry credential. |
| Slack and F3 Nation App | Existing F3 Slack App Testers app ID, staging discovery key, and privately entered regional editor key for the test workspace. |
| Credential storage | Put database URI, Slack OAuth/signing values, discovery key, and environment-local encryption ring in provider secrets. Keep an independently recoverable copy of the key ring in the approved secret manager. Keep the DigitalOcean deployment credential in GitHub’s `staging` environment. |

The proposed staging subtotal is **$20/month** before extras if the entry MongoDB plan passes the transaction check. Public prices and regional listings are planning evidence. Verify the exact project quote and availability at approval. [App Platform pricing](https://docs.digitalocean.com/products/app-platform/details/pricing/), [MongoDB pricing](https://docs.digitalocean.com/products/databases/mongodb/details/pricing/), [MongoDB availability](https://docs.digitalocean.com/products/databases/mongodb/details/availability/).

## Launch and cutover after approval

1. Select the latest successful **CI push to current main**. The existing staging deployment job updates an app by ID, so the first App Platform app needs a bootstrap image. Build and publish that checked revision as Linux AMD64 to GHCR, record its digest, and use that digest to create the first app from [the staging template](../../deploy/staging.app.example.json). Record the original image digest, deployment ID, and revision for rollback. Leave the provider’s image autodeploy disabled.
2. Provision the staging database with TLS and restrict network access to the approved app and temporary drill operator. With disposable drill data, verify transaction commit and rollback, uniqueness, and tenant isolation. Verify the provider’s backup status and alert recipients. Check the new app’s `/health/ready` revision and `/health/live` before changing Slack.
3. Record the existing Slack callback URLs, then pause the ngrok-backed Yeti process before routing the test Slack app to the hosted origin. Change Events, Interactivity, Select Menus Options Load URL, and the slash command to `/slack/events`. Add the hosted `/slack/oauth_redirect` and install through the hosted `/slack/install`. Complete staging setup with the regional key. Coordinate the cutover as a fresh staging installation unless a separate data move has been approved.
4. Set the GitHub staging environment variables `DIGITALOCEAN_APP_ID`, `DATABASE_CLUSTER_ID`, `SLACK_APP_ID`, and `APP_BASE_URL` to the verified resource identities. Confirm that the App Platform spec has matching values and that the next successful main CI run can produce the `staged-release` receipt. Enable `STAGING_DEPLOYMENT_ENABLED` after those bindings are in place.
5. Record the CI and staging run URLs, image digest, health revision, and operator. Exercise the [manual Slack smoke](../verification/manual-entry.md) and [linked-entry refresh](../spec/season-backfill.md#synchronization-acceptance) with approved fixtures. Rehearse rollback to the known-good application digest while retaining the staging database. If Slack cutover itself must be reversed, pause the hosted process before restoring the original callback URLs and resuming the ngrok process.

Follow the [release runbook](release.md#managed-recovery-drill-and-cutover) for managed restore and measured recovery. Production activation and its resource quote are separate approvals.
