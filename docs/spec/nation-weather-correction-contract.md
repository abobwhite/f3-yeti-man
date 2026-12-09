# Nation weather editing contract

Accepted December 9, 2026 for [#107](https://github.com/abobwhite/f3-yeti-man/issues/107). The user's decision supersedes that issue's earlier requirement for a new conditional endpoint: use the existing event-instance update, read fresh metadata and write back all existing fields with weather added. The user also explicitly approved corrections to existing weather after preview and Save.

## Existing Nation API

`GET /v1/event-instance/id/{id}` supplies the current event and metadata. Authenticated `POST /v1/event-instance` accepts `{ id, orgId, startDate, meta }`. Yeti sends the same verified organization/date and fresh metadata with only weather additions/corrections. The [inspected router](https://github.com/F3-Nation/f3-nation/blob/cf0454e0afdaa36f0c88c5e5ca930809fa26611b/packages/api/src/router/event-instance.ts) replaces metadata; it does not provide compare-and-set or an atomic nested merge. Preserve every sibling present at the final read. There remains a read/write window in which another Nation writer can change metadata; Yeti cannot guarantee preservation of changes made inside that window. This is the accepted limitation of the selected API, not an implemented upstream concurrency guarantee.

The [authentication middleware](https://github.com/F3-Nation/f3-nation/blob/bc0b82387f6fb2f9502cd4e10136b883039a67b8/packages/api/src/shared.ts) and event router enforce the API key's permissions. Yeti additionally resolves the current Slack actor's exact Nation identity and current editor/admin role on the persisted AO, region or ancestor before a weather write. Yeti membership/admin status alone grants no upstream permission. This does not impersonate the user or assume delegated authentication. Foreign events require the same permission checks. Adoption of existing weather is read-only upstream.

## Stored manual weather

Yeti writes `status: captured`, `source: manual`, exact finite `temperature_f` in −40..120, `entered_at`, `entered_by: { nationUserId, teamId, userId }` and `operation_id`. No observation time or provider is invented. Nation's [weather reuse logic](https://github.com/F3-Nation/f3-nation/blob/e827d60d13740c9b128f56fea234e53264154f0c/apps/slackbot/utilities/weather.py) recognizes `captured` and `unavailable`; `captured` is necessary to preserve manual weather on later Backblast edits. Yeti recognizes the manual schema before the provider schema and retains manual attribution in its immutable snapshot. Existing sibling weather fields are retained; replacing a provider reading also preserves its full original object in `original_capture`. Repeated corrections retain that original context rather than nesting copies. Yeti scores actual temperature only, never retained feels-like/GMI/provider-derived values.

A fill operation preserves any weather already present. An explicit correction compares the fresh weather fingerprint against the preview before POST. This detects changes before the final read, not changes inside the remaining network window. Unchanged Save/adoption never POSTs.

## Coordination and recovery

Opening, previewing and Cancel save no editor draft or weather. Explicit Save creates an actor/tenant-scoped durable operation. Before writing, recheck local membership, setup/configuration/scoring state, source proof, exact instance, entry version, current upstream permission and both affected season locks. A write intent and per-instance Yeti write lock are committed together in one MongoDB transaction before POST; confirmation/rejection also releases the lock atomically with the operation state. That lock coordinates Yeti operations across workspaces; it does not lock other Nation clients.

Confirm the full saved weather through a separate GET before accepting a scoring snapshot. POST is never automatically retried. If the outcome is unknown, retain the prior points and use operation/actor/temperature attribution to reconcile by read only. Unknown writes keep their Yeti lock until confirmed. A known rejection permits a new reviewed operation. Confirmed Nation success followed by a local lock or changed facts remains visibly pending; never force locked scoring, roll back Nation or silently become a local override. `/yeti nation` reopens the latest saved result; an operation ID selects an older actor-owned result.

Manual acceptance uses the same immutable ledger revisions, uniqueness, tenant/source/read/configuration/scoring/season fences and summary outbox as automatic capture. The success receipt commits in the same MongoDB transaction as the ledger acceptance and source binding. Recovery therefore does not depend on a modal or an unchanged summary/source after success. Replay creates neither another POST nor another fact revision. The coordination record is saved only after explicit Save, separately from discarded modal state.

## Official workout linking

An unlinked summary is labeled **Not linked to F3 Nation** and offers **Link F3 Nation**. Search official regions, AOs, dates and actual posted event instances, including nonparticipating regions. Preview exact/rounded weather, local attendees, date/time, points, previous facts and destination before adopting Nation facts. Existing local temperatures are never uploaded by attachment. Missing/unusable weather opens the explicit temperature editor. Preserve manual history and canonical source identity; downrange delivery is a separate destination.

Only exact Nation identities belonging to active local workspace PAX can earn credit. Retain original AO-local context; competition eligibility uses the competition timezone. Accepted manual links refresh current facts every five minutes while capture is enabled, active and unlocked; they do not harvest other events. Explicit manual Save remains available when automatic capture is off.

## Evidence and limitations

See the [verification guide](../verification/nation-editing.md). Synthetic API contracts, real isolated MongoDB transactions, signed Slack HTTP interactions and process-death tests exercise this implementation. No live Nation weather write was used as an implicit test. The user confirmed Nation automatic weather capture is not deployed to staging yet; live provider capture acceptance remains separate. The generic endpoint's current deployment/key permission and the UX must still be checked with the user's deliberately selected staging Backblast.
