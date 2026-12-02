# Spec delta: F3 Nation read integration

Status: requested December 2, 2026; directory/read-adapter implementation under [#101](https://github.com/abobwhite/f3-yeti-man/issues/101), pending [PR #102](https://github.com/abobwhite/f3-yeti-man/pull/102) review. Automatic ingestion remains separately gated. Inherits [the common contract](SPEC-common.md). This delta supersedes the direct-API deferrals in D17, COMMON verification, FOUND-06–09 and INGEST-05–09/16/A9. All unrelated requirements remain in force.

## Ownership and setup

F3API-01: F3 Nation owns region names, AO membership/names/active state and recurring workout days/times. Foundation owns the authorized Slack-workspace → F3-region link, local AO identity and verified public Slack-channel mappings. Keep the five existing module boundaries. Foundation supplies the read-only directory provider; ingestion consumes official event/attendance reads through that boundary. Yeti Man never writes F3 Nation data.

F3API-02: New setup searches regions through an external-data dropdown, selects a stable numeric F3 organization ID and explicitly confirms the competition timezone (the organization contract supplies no timezone). Load every active AO under that region and require a verified channel for each, including AOs with no weekly workouts. Use `meta.slack_channel_id` as a suggestion only; verify locality, public/nonshared status, actor membership and app invitation using existing Slack checks. Never infer identity from AO/channel names or silently rebind historical local AO IDs. Existing manual configurations remain readable and explicitly linkable; do not reset the development seed or migrate populated installations automatically.

F3API-03: Query regional AOs and recurring first-F events with complete bounded pagination. Store region/AO references and channel mappings rather than another editable canonical directory. Disposable bounded caches and immutable configuration/entry audit snapshots are allowed. Render API names/schedules read-only. Deduplicate weekday/time defaults; normalize `0530` to `05:30`. An AO without a recurring workout has no invented default and needs an explicit entry time. New upstream AOs require mapping/reconfirmation; removed/inactive AOs remain identifiable in history and cannot silently become new-entry choices. Upstream changes never rewrite saved entries or locked scores.

F3API-04: Validate responses and cross-check returned region/AO IDs even when filtered endpoints are used. Bound requests, pagination, response sizes and cache lifetime; fail visibly on unavailable/incomplete data rather than returning a partial region. No raw upstream errors, credentials, roster/prose or contact information in logs. Public directory reads need only `Client: f3-yeti-man`; use server-side `F3_NATION_APP_KEY` as Bearer credentials only for reads requiring additional access. Never expose the key in Slack/UI.

## Backblast reads

F3API-05: The inspected OpenAPI 6.14.0 documents no webhook/subscription contract. Retain verified signed Slack Backblast events as triggers; do not invent a webhook receiver or introduce national polling/history harvesting. Prefer an exact event-instance reference when available; otherwise query the linked region/AO and workout date, validate every result and require an unambiguous match. Never choose the first same-day result. An instance must have actual Backblast evidence; merely creating a planned instance is insufficient.

F3API-06: Prefer the official instance date/time and actual attendance (`isPlanned=false`) including Q/Co-Q types over scraped facts. Keep source IDs, fetched-at time and field provenance distinct from `entryId` and Slack source identity. API failure/ambiguity leaves an explicit review warning and the supported Slack/manual completion path. Planned attendance/HC never earns points. API updates/deletions never alter confirmed competition facts automatically; retain Save, Modify, setup/reply gates, season locks, archive/deduplication and durable inbox/outbox contracts.

F3API-07: Attendance returns numeric F3 user IDs and labels, not guaranteed local Slack accounts. Preserve these as external candidate identities; never match by display name or credit them as Slack users. Use verified Slack roster identities where available and flag unresolved attendees/Qs for review. F3-user ↔ Slack-user resolution, cross-region competition and write-back are explicitly deferred.

## Verified contract and acceptance

Contract inspected December 2, 2026: [API reference](https://api.f3nation.com/docs), [OpenAPI JSON](https://api.f3nation.com/docs/openapi.json). Read-only live probes verified bracket-array queries, paginated `orgs/total`, `events/totalCount`, `eventInstances/totalCount`, bare instance detail, `attendance` envelope, `PAX`/`Q` attendance types and AO metadata channel suggestions. The last two endpoint response schemas are unspecified in OpenAPI; use deliberately narrow runtime schemas with synthetic fixtures. No personal responses or credentials are committed.

- Directory: `GET /v1/org` (`orgTypes[0]`, `parentOrgIds[0]`, `searchTerm`, `pageIndex/pageSize`), `/v1/org/id/{id}`, `/v1/event` (`regionIds[0]`, `eventCategories[0]=first_f`).
- Instances: `GET /v1/event-instance` (`regionOrgId`, `aoOrgId`, `startDate`, `startDateTo`), `/v1/event-instance/id/{id}?includeSlackChannelId=true`.
- Actual roster: `GET /v1/attendance/event-instance/{id}?isPlanned=false`.
- Runtime: fixed HTTPS origin, required Client header, authenticated GETs only where needed, no arbitrary linked URLs or redirects carrying credentials. Documented limit: 500 requests/60 seconds; honor rate limits without unbounded retry.

Acceptance: searchable region selection; every active AO mapped; absent/foreign/private/uninvited channels rejected; all pages read; schedule defaults come from API and change without re-entering local schedules; directory outages/added AOs fail visibly; stable local identities and historical/locked facts survive linking. Unit tests cover adapters, validation, normalization, ambiguity, errors and wizard rules. Real-MongoDB tests verify minimal linked persistence, audit/version guards and tenant isolation. Ingestion activation remains subject to T24–T30/C4's actual trusted-source fixture, durable delivery and capture acceptance; implementing read adapters does not complete those tasks.

Use affected `node --test` files while iterating and `npm run check` at the code-batch boundary. Preserve all existing coverage and invariant gates. Source/tests stay within the owning modules and existing Node/TypeScript/Zod toolchain.
