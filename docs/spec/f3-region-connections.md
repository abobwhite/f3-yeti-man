# Regional connections and direct downrange entries

Accepted December 16, 2026; implemented for review under [#121](https://github.com/abobwhite/f3-yeti-man/issues/121). Inherits [COMMON](SPEC-common.md) and [F3 Nation App integration](f3-nation-integration.md). Supersedes the deployment-wide runtime credential assumption. The existing manual weather correction contract remains unchanged.

## Ownership and credentials

F3API-16: One official F3 Nation App region belongs to one Slack workspace within a deployment environment. Save the region claim and encrypted regional credential transactionally after explicit administrator confirmation. Concurrent claims cannot both succeed. Region ownership survives uninstall, key removal and reinstall; changing or transferring a region requires a separately reviewed migration. Staging and production have independent databases and upstreams. Existing competing region configurations block adoption without selecting a winner or modifying history.

The first step of Configure setup includes region, regional API key and timezone. On Next, validate the key’s own editor/admin grant on that region or an ancestor and load the AO catalog before persisting the connection and advancing in the same wizard. A fresh Home offers Configure setup and Manage admins; season controls appear only after setup is complete. The existing Region editor handles credential replacement, alongside the timezone. Its replacement field stays empty and optional while a key is saved. Successful directory reads alone do not prove editor access. The read-only `GET /v1/org/mine` contract returns the credential's grants; validate the active region/ancestor chain through `GET /v1/org/id/{id}`. See the [upstream organization router](https://github.com/F3-Nation/f3-nation/blob/e7ef86a808215cad45b84cb0512835d884537966/packages/api/src/router/org.ts). Use no mutation to test permissions and never put a secret in a URL.

F3API-17: The deployment credential is for region discovery only. Regional catalog, schedule, event-instance, attendance, identity and weather requests use the current workspace's encrypted regional credential. Never fall back to the discovery credential or borrow another workspace's key. Validate current installation and region binding, isolate caches by workspace and credential version, and reject stale bound clients after rotation. Foreign event reads use the home workspace's credential; foreign weather writes still require upstream permission on the actual AO. Eligible local members may initiate explicit weather edits using the regional service key; do not reintroduce personal editor-role checks.

Reuse the AES-256-GCM key ring with authenticated encryption context including upstream origin, Slack workspace, local region and official region. Store no plaintext credential in configuration, wizard drafts, audit, logs, jobs or modal metadata; never redisplay the saved key. The region step is administrator-checked, tied to the current wizard and version, replay safe and audited without secrets. Canceling the region form before Next stores nothing. A successful Next saves the key to load regional data before other competition settings are confirmed. Slow validation acknowledges within Slack’s deadline and updates the same wizard view with the next step or an inline retryable error. Revocation/uninstall erases credentials while retaining the claim and history; stale revocation events cannot erase a later reinstall's connection.

Existing installations must explicitly connect a regional key; preserve configuration and competition history while access is unavailable. Keep Region → Edit available for an existing installation even when its regional credential or directory access is unavailable. The ignored local seed profile may supply an explicit regional key separately from its configuration; it must undergo normal permission/ownership checks after OAuth, and must never overwrite an existing saved connection.

## Direct downrange entry

F3API-18: Home offers Add downrange entry for eligible members after setup. Search official region → AO → date → posted event instance, including nonparticipating regions. Choose the result channel (configured downrange channel by default, otherwise a configured local AO channel). No local placeholder or downrange cross-post is required. Preview current official weather, verified local attendance, timezone/date, score and destination before explicit Save.

Keep the competition tenant in the current workspace. Record the actual original official Backblast channel/timestamp as source provenance; never invent a Slack message. A result posted into a different local channel is a new top-level summary, not a thread under a foreign timestamp. Require a current verified local public/writable destination that remains configured at commit.

Reuse immutable weather snapshots, exact identity links, official-instance tenant deduplication, audit, archive, season/scoring locks and version/generation fences. Creating an already-bound entry requires review of that entry, not another credit or silent restoration. Existing weather adoption is read-only upstream. Missing weather or explicit corrections use the existing reviewed F3 Nation App-first write/confirm/recovery path. Never replace it with captureWeather, which neither accepts a manual temperature nor overwrites a stored reading.

## Separate follow-up

[#122](https://github.com/abobwhite/f3-yeti-man/issues/122) tracks optional, durable, retryable season-to-date backfill during setup after this batch is reviewed and merged. Example: installation December 16 offers eligible posted workouts from December 1. Define missing-weather handling, downrange discovery and historical posting UX when that task begins. This batch does not start a backfill or import history.

## Verification

See the [staging verification guide](../verification/region-connections.md).

Unit rules cover permission grants, invalid evidence, cache/credential boundaries and private UI copy. Real isolated MongoDB tests cover competing ownership claims, encryption/context binding, rotations, replay, conflicting legacy mappings and removal/reinstall. Signed Slack tests cover connection Cancel/admin Save/errors/slow results and direct downrange search/preview/save without a local post. Preserve existing correction, automatic capture, snapshot, tenant, archive and lock regressions. No live Slack post or upstream weather write is an implicit test target.
