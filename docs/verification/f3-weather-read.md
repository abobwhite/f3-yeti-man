# F3 Nation weather snapshots — verification

Scope: [#106](https://github.com/abobwhite/f3-yeti-man/issues/106), [PR #108](https://github.com/abobwhite/f3-yeti-man/pull/108), F3API-08–15. Checked revision/file hashes and current gate status are in [PROGRESS.md](../../PROGRESS.md).

## December 8 snapshot foundation

The confirmed interview replaces Nation-only storage with Nation authority plus immutable Yeti scoring snapshots. See [F3API-08–15](../spec/f3-nation-integration.md#nation-authoritative-weather-and-yeti-scoring-snapshots). This PR now accepts fractional Nation weather, returns the exact value and rounded scoring value/rule, and validates a shared manual/Nation snapshot model. New ordinary manual Save/Modify stores a local snapshot in entries and before/after revisions. Legacy documents without a snapshot remain readable without rewriting their history or inventing upstream provenance. Ordinary local edits retain an accepted Nation snapshot; changing its temperature or reference requires the future verified upstream correction/attachment flow rather than a silent local override.

Normalization is nearest integer, halves away from zero, versioned `nearest-integer-half-away-from-zero-v1`; raw supported range is checked before rounding and negative zero normalizes to zero. Source checks and field-level missing/unavailable/invalid/out-of-range review remain unchanged. Existing manual inputs still require whole degrees until decimal editor and Nation-first correction UX are implemented together.

The new tests first failed for absent scoring values/model and manual snapshots (`/tmp/yeti-snapshot-red.log`, `/tmp/yeti-snapshot-persistence-red.log`). Affected unit/orchestration tests passed (19); real MongoDB Save/Modify/idempotency/tenant/lock tests passed (4), with explicit assertions that original revision snapshots remain unchanged. Full gate passed: typecheck/lint/build, 250 unit / 404 coverage / 154 standalone integration tests, 97.99% lines / 91.54% branches. Checked hashes and logs are in [PROGRESS.md](../../PROGRESS.md).

December 8 read-only API schema/source inspection verified the exact Slack-member resolution endpoint (`GET /v1/slack/user/{slackTeamId}/{slackUserId}`), but no dedicated downrange settings read endpoint was documented in staging OpenAPI 6.15.1. Upstream Backblast code stores `meta.downrange_posts` with workspace/channel/message references and omits weather from cross-post text. The user's confirmed channel default is instead the current workspace's existing exact #downrange, overridable/clearable and optional. No signed source fixture or captured-weather live acceptance is claimed from that schema inspection.

**Not activated by this foundation:** automatic create/sync (#109), downrange channel UI/listening/search/attachment (#110), Nation-first weather writes and recovery (#107), or population of Nation snapshots on live entries. The schemas and guard rails are foundations for those reviewed runtime slices. No Nation write was attempted; no staging entry was added/edited/reset.


## Upstream and staging evidence

[Upstream PR #1946](https://github.com/F3-Nation/f3-nation/pull/1946) merged December 3 at `304eaf95eb3c884232869eaa2a14050538587f54`. Its [pinned contract](https://github.com/F3-Nation/f3-nation/blob/304eaf95eb3c884232869eaa2a14050538587f54/docs/specs/slackbot-backblast-weather.md) places captured or unavailable weather in event-instance `meta.weather`. Pinned `apps/slackbot/utilities/weather.py` emits UTC observation timestamps and numeric actual-air temperatures with one decimal; the Slack display setting and feels-like/GMI do not determine the Yeti candidate.

December 7 read-only staging probes verified API reachability (OpenAPI 6.15.1) and catalog membership of the two configured official AOs over 14 days: 13 instances, all without posted Backblast evidence/matching channel metadata or weather. A bounded installed-bot history read verified `f3slackapptesters.slack.com` and read 12 messages, none from the configured trusted F3 bot and no usable official-instance reference. No source check was relaxed to accept a planned/foreign instance. **Live captured-weather and end-to-end automatic-capture acceptance remain unverified.** An existing authorized staging Backblast is still needed.

Generic event-instance metadata POST is not evidence of conditional weather correction semantics. No weather write or production API probe was attempted. Private identifiers/responses/credentials remain outside tracked files. Preserve the running primary sandbox and real data; a separate disposable Docker replica set is used for checks.

## Superseded checks and review

The original December 7 read-only revision `a4335d1` passed typecheck/lint/build, 245 unit / 399 coverage / 154 integration tests (97.95% lines / 91.44% branches). Its first coverage run timed out in the existing summary lock/unlock HTTP test; the isolated and full reruns passed unchanged. Those results do not cover December 8 snapshot edits.

During December 8 review, a near-half floating-point case exposed an add-then-floor rounding error: `0.49999999999999994` incorrectly rounded up. The test reproduced it, and rounding the absolute value before restoring sign corrected both positive/negative near-half cases. `/tmp/yeti-snapshot-check.log` was intentionally stopped (EXIT 143) so the final gate uses a consistent code revision. Precision reproduction/green logs are `/tmp/yeti-snapshot-precision-red.log` and `/tmp/yeti-snapshot-precision-green.log`; the final gate is `/tmp/yeti-snapshot-check-final.log`.

Self-review covers source authorization before weather exposure, exact versus normalized temperature consistency, legacy compatibility without migration, server-owned provenance (client payload cannot inject a Nation snapshot), ordinary-edit override/reference-change denial, immutable real-Mongo revisions, module/type boundaries and bounded processing/no additional API calls. Runtime write/ingestion/downrange acceptance remains in #107/#109/#110.
