# F3 Nation weather read adapter

Scope: [#106](https://github.com/abobwhite/f3-yeti-man/issues/106), F3API-08/09. This is an additive read adapter, not runtime weather prefill, upstream correction or temperature-storage cutover. The authoritative [integration contract](../spec/f3-nation-integration.md) and [contract-discovery task #107](https://github.com/abobwhite/f3-yeti-man/issues/107) retain those gates.

## Upstream evidence — December 7, 2026

- [Upstream PR #1946](https://github.com/F3-Nation/f3-nation/pull/1946) merged December 3 at `304eaf95eb3c884232869eaa2a14050538587f54`. Its [pinned contract](https://github.com/F3-Nation/f3-nation/blob/304eaf95eb3c884232869eaa2a14050538587f54/docs/specs/slackbot-backblast-weather.md) places captured or unavailable weather in event-instance `meta.weather`.
- The pinned `apps/slackbot/utilities/weather.py` emits UTC `observed_at` through `_iso_z`, sources `nws` / `open-meteo` and numeric actual-air `temperature_f` rounded upstream to one decimal. Whole-degree Yeti rules remain in force: fractional candidates require review rather than implicit conversion. The Slack display setting and feels-like/GMI never determine the actual-air candidate.
- Staging OpenAPI 6.15.1 is reachable. Generic event-instance POST accepts metadata but does not document a weather correction endpoint or conditional/version field. No mutation was attempted and no production API probe was used.

## Read-only staging evidence

Primary workspace: `f3slackapptesters.slack.com`, with the existing ignored seed profile and installation. A bounded probe used the configured region and two mapped official AOs over the preceding 14 days. It verified catalog membership and checked every returned detail against instance/AO/parent-region/date/channel/active/public/posted-Backblast constraints.

The API returned 13 instances; all lacked posted Backblast evidence and matching Backblast channel metadata. None contained weather. A separate installed-bot history read verified the workspace and read at most 50 messages per mapped channel: 12 messages total, zero from the configured trusted F3 bot and zero usable official-instance references. No foreign or planned instance was accepted by relaxing the adapter's existing checks.

This establishes API reachability and an explicit live evidence gap. It does **not** establish deployed captured-weather availability or end-to-end prefill. Verification needs an existing authorized staging Backblast with weather metadata. No source message was posted/edited, no weather written and no staging data reset. Private responses, identifiers and credentials stay outside tracked files.

## Automated acceptance

The new weather tests first failed against the prior reader because the weather candidate was absent (`/tmp/yeti-weather-read-red.log`). The implementation then passed all five affected reader tests and TypeScript checking. Tests exercise both sources, −40/0/32/120 boundaries, distinct feels-like temperature, omitted/null/malformed metadata, unavailable status, invalid source/time/number, fractional/out-of-range values, and denial for foreign/private/inactive/unposted instances or foreign attendance. Malformed weather retains valid attendance while exposing only a stable review reason.

The full repository gate passed: typecheck, lint, build, 245 unit tests, 399 coverage tests (97.95% lines / 91.44% branches), and 154 standalone integration tests. The first run timed out in the existing summary lock/unlock HTTP test during coverage; the isolated test and full rerun passed unchanged. Both logs are preserved. Details and checked file hashes are recorded in [PROGRESS.md](../../PROGRESS.md). No persistence behavior was added; existing real-MongoDB tenant, scoring, audit, duplicate and lock tests remain required by the full gate. No thresholds or invariant assertions were weakened.

Code review covered correctness against the pinned payload, module/type boundaries, source authorization before weather exposure, bounded processing with no extra API requests, explicit review states, and exclusion of raw invalid metadata. Remaining limits are the live captured-weather gap, unresolved fractional normalization, safe upstream correction/versioning and runtime ingestion prerequisites (#29–#36).
