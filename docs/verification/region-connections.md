# Regional connections and direct downrange verification

Scope: [#121](https://github.com/abobwhite/f3-yeti-man/issues/121). Use the existing F3 Slack App Testers workspace with the staging F3 Nation App. Automated checks use synthetic API/Slack responses and isolated real MongoDB; they do not establish live upstream acceptance or authorize a production deployment.

## Staging checks

1. **Connect before setup.** From Home, choose Connect F3 Nation App, search for the correct region and supply its staging editor API key. Cancel once: no connection should be saved. Reopen and Save: the connection should succeed, the saved key should never be redisplayed, and competition setup should show that region as read-only. Existing competition settings and entries must remain intact.
2. **Invalid key and rotation.** Try an invalid or insufficient key. Expect a specific private error and retry controls; the prior saved connection must continue to work. A valid replacement saves directly. A slower validation should show progress and then its result automatically, with Done after success. No key should appear in Home, channel messages or modal metadata.
3. **Ownership.** Automated concurrency tests prove two workspaces cannot claim one region. If a separate authorized staging workspace is already available, selecting the same official region there must fail without changing the primary workspace. Reinstalling the owning workspace must retain its history and ownership and require reconnecting its erased credential. A second workspace is not required for the other manual checks.
4. **Direct downrange entry.** Click Add downrange entry from Home. Choose an official foreign region/AO/date and an already-posted Backblast containing a local attendee and usable weather; it need not have a local downrange cross-post or participate in Yeti Man. Review temperature, local PAX, points, original timezone/date and result channel. Cancel once and verify no entry; then Save and expect one entry and one local summary. The summary must not thread under a foreign message timestamp. Repeat the selection: expect an existing-entry notice rather than duplicate credit.
5. **Optional destination.** With a downrange channel configured, it should be the default result destination. With downrange disabled, direct entry should remain available with a configured local AO channel. An unconfigured/private/unwritable destination must fail without accepted scoring. Automatic downrange listening remains disabled when the setting is empty.
6. **Existing correction behavior.** Modify temperature on a selected staging Backblast for which the regional key has edit permission. The F3 Nation App must store and confirm weather before Yeti accepts the snapshot. Cancel stores nothing, known failures remain retryable, and a locked season accepts no new score. Foreign AO corrections require actual upstream edit permission; a home-region key does not acquire that permission through Yeti.

## Automated evidence

The batch's PR and current PROGRESS handoff record the exact checked executable commit and full gate results. Focused coverage includes key role/ancestor validation; encrypted context binding; competing claims, versioning and replay; catalog-cache isolation and rotation; audit rollback; event-fenced credential removal/reinstall; signed connection acknowledgement/cancellation/errors; direct foreign selection and top-level delivery; missing-weather upstream-first completion; and a season locked after preview. Existing generic-metadata correction and automatic-capture regressions remain in the full suite.

The container smoke checks the pinned non-root AMD64 runtime under a 512 MiB cap, bounded readiness and shutdown, startup failure cleanup and a synthetic dump/restore comparison. This is not managed-host backup/restore or representative-load acceptance.

## Rollout and follow-up

Stop older app processes before enabling regional connections so legacy writers cannot bypass ownership claims. Connect existing installations explicitly; never copy the discovery key into regional records automatically. Conflicting legacy region links require operator review rather than an automatic winner. Keep the environment-specific discovery key and encryption ring in provider secrets; regional keys live encrypted in the database.

Season-to-date backfill is separately tracked in [#122](https://github.com/abobwhite/f3-yeti-man/issues/122). This batch does not import earlier workouts automatically. Interview the remaining backfill coverage, missing-weather and historical-posting details after this PR is approved and merged.
