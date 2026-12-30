# Manual-entry checkpoint (C1 / #16)

## Scope and current result

Baseline: admin wizard PR #84 merged as `2b7e110`, incorporating the manual-entry changes through PR #80. This checkpoint verifies manual capture and private corrections. It does not enable priority-2 features, production setup bypasses, or a production rollout.

The local HTTP smoke runs the actual app composition, signed ingress, OAuth installation, the six-step setup wizard and its final durable confirmation/Home receipt, durable Save worker, ledger transactions and summary outbox against a real isolated MongoDB replica set. Only the Slack Web API is a loopback fixture. `npm run test:local` starts and stops this local app automatically; no Slack credentials, deployment or public tunnel are needed. This proves the local application path, not rendering in Slack's desktop/mobile clients.

Live Slack verification has resumed after the admin wizard merged. The sandbox app, local endpoint, ngrok tunnel and OAuth installation are configured. The user authorized synthetic Save/Modify summaries in the sandbox AO channel (formerly #general, now #ao-general) and a non-AO origin in #watercooler. Two usable human logins are now verified: Alex White and abobwhite2. Both are active local human accounts; actor B is not a designated admin. Single-actor observations alone were partial evidence; later two-account observations completed the remaining manual cases. The harness must not turn a missing prerequisite, partial run or operator omission into a passing result. A local mock run is not a replacement for the live acceptance gate; #16 stays open until that gate is reviewed.

Live evidence is recorded in [manual-entry-live.json](manual-entry-live.json). AO Cancel has operator confirmation plus readback: the fixed AO and regional 05:30 default rendered, Cancel closed the modal, the new draft is cancelled and public/entry state stayed unchanged. The artifact records AO and non-AO Save/Cancel plus duplicate protection as passed; its overall status is now passed after completing the two-account and final visual checks. The user confirmed a separate November 29–30, 2026 test season through the wizard; readback verified it. AO Save passed with human confirmation and readback of one public summary and matching committed temperature, points, PAX, actor and version. The existing competition seasons remain intact. The user confirmed the entry UX refinements. A subsequent single-account Modify Cancel was confirmed by the operator and readback: the new draft was cancelled, public output and entry/revision counts stayed unchanged. Yeti Man membership in the non-AO channel is now verified. Single-account Modify Save also passed operator confirmation and readback: the same entry and sole summary changed to 10°F/4 points, exact PAX and actor facts matched, and exactly one revision was added (version 2 to 3). The initial observer expected version 2, then resolved the prior-version mismatch against the retained baseline revision count. Non-AO Cancel also passed operator confirmation and readback: private AO selection worked, the new draft is cancelled, and public state plus entry/revision counts stayed unchanged. Non-AO Save passed operator confirmation and readback for the second workout slot: exactly one matching new AO summary and committed entry at 20°F/2 points/version 1, with matching PAX/actors, and no public change in the non-AO channel. Duplicate protection passed operator confirmation and readback: no summary or entry/revision change. Invalid/future inputs were blocked without saved/public changes, but future-date submission lacked an inline explanation; the fix now validates the canonical workout reference before queueing and returns field-anchored errors, with ledger checks retained. Unit and signed HTTP regressions pass; the operator confirmed a fresh future submission stays in the editor, shows the inline date error and preserves inputs. Readback verified no entry/revision/public-output changes. The invalid_future case passed before the later expiry and distinct-actor checks below. The first expiry attempt failed before reaching the tunnel; retry reached the app and correctly prevented saving, but displayed expiry beside temperature. Confirmed expiry now replaces the editor with a separate Close-only notice; ambiguous expiry-or-stale outcomes use neutral wording. Unit/signed HTTP regressions and Block Kit validation pass. The operator then confirmed the separate notice and fresh reopening. Readback verified unchanged public output and entry/revision counts, and a new editing/unexpired draft. The expired case now passes; all single-account live checks are complete. Preflight/setup/admin-denial and distinct-actor Modify are now verified. The final two-editor attempt also protected the saved entry and retained/cancelled the stale proposal; its ordinary-text error prompted a standard modal error-alert styling fix. Unit/integration checks and all seven error payloads validate; final visual conflict-alert retest passed. The operator confirmed the styled alert; exact draft/receipt/revision and summary readback verified that actor A saved 10°F/4 points (the observed variation from the requested 0°F), version 7→8, while actor B’s v7 proposal of -10°F was blocked and cancelled. Both PAX, creator attribution, two-entry/two-summary uniqueness and non-AO output were preserved. This is resumed human-guided evidence using the harness read-only helpers, not a claim of a new uninterrupted CLI run. The later actor-B Modify Cancel and Save cases also passed operator confirmation and readback, including distinct modifier attribution and both PAX; their formal cases are now recorded.

Early managed hosting and checked-main delivery are tracked in [#81](https://github.com/abobwhite/f3-yeti-man/issues/81), reusing the necessary slices of #47–#49. A tunnel to the local app can supply the live endpoint before managed hosting exists.

## Automated evidence map

| Acceptance | Evidence |
|---|---|
| Admin-confirmed setup; AO/non-AO capture; Save/Modify/Cancel; actual actor attribution; private drafts/public committed summaries | `tests/integration/entry-capture/http-smoke.test.ts` drives real signed HTTP requests and both workers; `manual.test.ts`, `modify.test.ts` and setup/runtime unit suites cover additional states. |
| Exact scoring boundaries; complete -40…120 domain/custom policies; 39/40/41 patch outcomes and corrections | `tests/unit/entry-ledger/rules.test.ts`; `tests/integration/entry-ledger/milestone.test.ts` persists boundary entries and computes patch eligibility from committed ledger facts. Reporting UI is outside C1. |
| Natural-key/receipt uniqueness, identity separation, rollback, tenant denial and snapshots | Ledger `entry-save.test.ts`, C1 `milestone.test.ts`, foundation isolation/dispatcher tests and capture summary tests. The bounded provider retry contract is exercised explicitly: only documented retry outcomes may be retried once after concurrent attempts settle, using the same command/key and asserting no partial receipt/facts. |
| Expired/concurrent forms, stale Cancel, config and both season fences | Capture `manual.test.ts` / `modify.test.ts`, ledger save/season tests. |
| Zod rejection of malformed input, stored facts, receipt and outbox results | Ledger unit rules and `milestone.test.ts`; corrupted documents stay confined to generated test databases, including foreign-tenant denial before decoding. |
| Live target/identity/actor/channel guards, read-only verifier, bounded pagination, redacted evidence and no partial-pass exit | `tests/unit/workspace-foundation/slack-smoke.test.ts`; no network calls. |

Run focused module checks during implementation, then the full gate at the batch boundary:

```sh
npm run test:local
npm run test:module -- workspace-foundation
npm run test:module -- entry-ledger
npm run test:module -- entry-capture
npm run check
COMPOSE_PROJECT_NAME=yeti-c1-verify npm run test:integration:docker
```

The Docker project name keeps checkpoint containers/volumes separate from ordinary development. Both modes run the same integration assertions with unique database names. Only remove the generated checkpoint project's volume after the run; normal development data must remain intact. Full and Docker suites also run on every PR/main build in CI.

Tested toolchain for this batch: Node 26.13.1, npm 12.2.3, TypeScript 7.0.2, Biome 2.6.9, Bolt 5.1.0, MongoDB driver 7.9.1, Zod 4.6.7, mongodb-memory-server 11.4.0, mongod/Docker image 8.0.30. Results/log paths and the checked revision are recorded in `PROGRESS.md` and GitHub checks; verbose logs are not committed.

## Options: public HTTPS to the local app

For repeated Slack testing, the default recommendation is an ngrok assigned dev domain: its stable URL avoids repeatedly changing Slack's settings. The HTTP receiver remains the same one used for managed hosting. Slack also documents [HTTP tunneling for local development](https://docs.slack.dev/tools/node-slack-sdk/tutorials/local-development/).

| Option | Setup and URL behavior | Fit |
|---|---|---|
| [ngrok dev domain](https://ngrok.com/docs/gateway/endpoints/agent-cli-quickstart) | Account/private agent credentials required; `ngrok http 3000` uses the account's assigned stable HTTPS dev domain across restarts. | Recommended for regular sandbox iteration. The [free plan](https://ngrok.com/docs/pricing-limits/free-plan-limits) currently includes one dev domain, up to three online endpoints, 1 GB/month and 20,000 HTTP requests/month. |
| [Cloudflare Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) | Install `cloudflared`, then `cloudflared tunnel --url http://127.0.0.1:3000`. No account/domain required; a new temporary `trycloudflare.com` hostname is assigned each start. | Fastest account-free trial. Update all Slack URLs and the harness origin whenever the hostname changes. No uptime guarantee. |
| [Named Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/get-started/) | Cloudflare account and a domain on Cloudflare required. Configure a stable public hostname routing to `http://127.0.0.1:3000`, using the provider's private credential setup. | Useful if you already manage a domain there and want a repeatable development hostname. |

Provider facts above were checked against the linked official documentation on 2026-11-29. These are setup options, not evidence that a tunnel is currently running.

ngrok's free browser interstitial can appear during the OAuth browser flow; visit the assigned domain first if necessary. Its docs specify that non-browser webhook requests do not see that page. Cloudflare Quick Tunnel email access and other interactive proxy-login gates cannot be placed in front of Slack's webhook requests. Keep the app's Slack signature/replay checks and OAuth state validation enabled; forward request bodies unchanged. Expose only the app port, never MongoDB. Do not export tunnel request captures containing OAuth codes, tokens or rosters into evidence.

## Start a real sandbox session locally

1. Use only an explicitly authorized developer sandbox/test workspace and a dedicated local database. A CLI organization ID (`E…`) is not the individual workspace team ID (`T…`) used for this app's OAuth installation. CLI login by itself does not install the app or configure its signing/OAuth secrets.
2. Prepare the sandbox Slack app using `manifest.json`. Supply signing secret, OAuth client credentials, app ID and a stable encryption key ring in ignored `.env` or a secret manager as described in README. No secrets belong in command arguments, checked-in manifests or evidence.
3. Run `npm run dev` for a disposable local replica set, or `npm run dev:docker-db` for persistent local development storage. Confirm `http://127.0.0.1:3000/health/live` returns `OK`. Disposable mode loses local OAuth/configuration when stopped; reinstall/reconfigure the sandbox on a fresh database.
4. Start the selected tunnel to port 3000. Let `ORIGIN` mean the resulting `https://…` origin. It is the **app endpoint**, not the Slack workspace URL.
5. Set the sandbox app's Select Menus Options Load URL to `ORIGIN/slack/events` for quarter-hour/typed-time suggestions. Set its Events request URL, Interactivity request URL and `/yeti` command URL to `ORIGIN/slack/events`. Register `ORIGIN/slack/oauth_redirect` in Slack. If the app also has a hosted redirect, set `SLACK_OAUTH_REDIRECT_URI` in your local `.env` to the tunnel callback so Slack uses it for local installs. Keep the committed manifest as a generic template.
6. Visit `ORIGIN/slack/install`, complete OAuth for the intended workspace, and invite the bot into the two public, local, unshared test channels. Use an `#ao-…` channel for the configured AO and a different, unconfigured non-AO channel. Two active local human/test actors are required; actor A is the designated Yeti Man admin and actor B exercises private modification.
7. Confirm `ORIGIN/health/live` returns the app's `OK`, then configure the harness below. No server-side test route, production fixture, setup flag or direct database edit is permitted to activate live capture.

All UI interactions use normal `/yeti`, App Home and saved-summary controls. The harness never fabricates live Slack trigger IDs or injects signed fixture requests into the real sandbox. The loopback HTTP smoke is a separate automated layer.

## Opt-in live harness

Create ignored `.env.slack-smoke` privately. Populate these names without pasting their values into an issue, PR, transcript or shared log:

```dotenv
SLACK_SMOKE_ISOLATED=sandbox
SLACK_SMOKE_ALLOW_WRITES=sandbox
SLACK_SMOKE_TEAM_ID=
SLACK_SMOKE_WORKSPACE_URL=
SLACK_SMOKE_APP_ID=
SLACK_SMOKE_BOT_TOKEN=
SLACK_SMOKE_AO_CHANNEL_ID=
SLACK_SMOKE_NON_AO_CHANNEL_ID=
SLACK_SMOKE_ACTOR_A=
SLACK_SMOKE_ACTOR_B=
SLACK_SMOKE_BASE_URL=
SLACK_SMOKE_DATE=
SLACK_SMOKE_TIME=
SLACK_SMOKE_TIMEZONE=America/Chicago
```

The two acknowledgments mean the operator has confirmed both isolation and authorization for synthetic Save/Modify summaries. Do not set them based only on permission to open/Cancel private forms. The harness cannot infer sandbox safety from a domain name; it requires that explicit operator confirmation, then verifies the token's exact workspace URL/team, bot/app identity, both actors and both public local channels. The reader uses only `auth.test`, `bots.info`, `users.info`, `conversations.info` and `conversations.history` with the manifest's existing scopes. It cannot post, delete, invite or alter Slack configuration.

Use the installed **bot** token privately for readback; this does not change the app's per-workspace OAuth token handling. `SLACK_SMOKE_WORKSPACE_URL` is the exact individual workspace URL returned by Slack authentication. `SLACK_SMOKE_BASE_URL` is the public HTTPS app origin. Use a real past date in the selected regional timezone and a previously unused time for this isolated test region. The second capture uses the next minute; do not reuse existing entry references. The configured test season must include that date and tomorrow so future-start validation is tested independently of season membership. Use the default scoring bands, the configured timezone (America/Chicago by default), replies OFF and the selected AO with a unique 05:30 default on every weekday. Other existing AOs may remain. The parser verifies the exact timezone in saved summaries; dates must precede today in that timezone.

```sh
npm run test:slack -- --workspace sandbox
```

Run in an interactive terminal, outside CI/production. Follow each case in Slack and enter `pass` only after observing every requested result. A Save must reach its saved link/public summary; accepted/pending is not a passing Save. The harness reads public summaries to check identity, temperature/points, roster, submitter/modifier, uniqueness and unchanged public state. Private visibility, widget defaults/errors and expiry are explicitly operator-observed. The expiry case requires 31 minutes of inactivity. A failed or partial run is nonzero; missing prerequisites produce exit 2 instead of a skip or pass. A later rerun must use unused workout references, not delete retained ledger data.

Cases: preflight; actual admin setup; AO Cancel/Save; non-AO Cancel/Save; Modify Cancel/Save; duplicate; two private editors/stale Save/Cancel; invalid/future fields; expired form. Dedicated real-Mongo tests carry lock/config-race, boundary and tenant assertions; live UI observations must not be described as automated proof of those database invariants.

The CLI prints a private temporary JSON evidence path. Evidence contains only run ID, timestamps, Node version, generic sandbox label, whitelisted case IDs/outcomes and whether evidence came from operator observation/readback. It excludes tokens, endpoint/workspace/channel IDs, raw messages and rosters. Store only that redacted result and a concise reviewed outcome; do not commit `.env`, raw API responses, tunnel captures or database dumps. Synthetic records remain confined to the authorized sandbox/local test storage; the harness does not delete competition history.

## Remaining milestone gate

A passing local or CI run does not close the live gate. Record the actual opted-in Slack result once all required human UI cases can be performed. The endpoint, sandbox installation and write authorization are now available; both human logins are available and verified. All 12 manual cases now pass in the resumed guided evidence. Review that evidence before merge or priority-2 work. The uninterrupted standalone CLI command was not rerun; no CLI pass is claimed. Keep partial observations explicitly incomplete; do not use a fake template user ID as evidence that a second person logged in. Review #16 before selecting priority-2 work; do not weaken setup, tenant, version, scoring or lock rules to obtain a passing milestone.
