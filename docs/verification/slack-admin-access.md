# Slack workspace administration and delegated app admins

User-confirmed policy supersedes the old designated-only FOUND-05 rule: Slack app policy controls member/app-manager installation and removal; all current workspace owners/admins inherit app administration, and app admins may designate other current local members independently of their Slack roles. FOUND-02/05, CONFIG-01/14, D08 and App Home guidance reflect this policy.

## Enforcement

The installation store verifies the OAuth installer's `users.info` response with the newly issued bot token before any credential write. It requires the expected user and local workspace, active human membership, excluding guests/bots. A successful OAuth grant supplies Slack app-policy authorization; no owner/admin flag is required. A Yeti Man designation alone cannot bypass Slack approval. Failed or invalid checks cannot replace active credentials. OAuth denial returns HTTP 403 with an actionable message; other OAuth error/state handling is unchanged. Existing installations and designated lists remain usable; no manual grants or destructive migration are needed.

Slack controls its consent/install UI. This app rejects unauthorized OAuth completion and credential activation; it does not change Slack workspace app-approval settings or uninstall/revoke an existing installation when a rejected attempt occurs.

Authorization is the union of the current explicit designation list and freshly verified local Slack owner/admin status. Inherited privileges are never copied into persistent designations. A Slack demotion removes inherited access on the next check/transaction attempt; an explicitly designated member keeps independent app access. The first verified installer is still bootstrapped as a designated admin, reinstall preserves designations, and removing the final explicit designation remains forbidden.

`withAdminCommit` performs inherited-role lookups outside its MongoDB transaction, fences the installation and region in the shared session, and binds proof to that actor/context and session. The driver transaction's first automatic retry is interrupted before writes so the outer loop can back off and reverify current roles outside a new transaction attempt. Bounds remain three attempts / ten seconds with 500 ms / one-second backoff. Unknown commit-result retries remain the driver's responsibility. Current explicit designations are checked under the region fence; unverified standalone sessions cannot use inherited access. Expired inherited evidence aborts/rolls back the transaction.

Slack's external role authority cannot share an atomic MongoDB commit. Inherited-role evidence expires within ten seconds, is refreshed on each attempt and checked again before returning the transaction callback; this bounded window is the explicit consistency limit. No remote Slack request runs inside a retryable database callback. Invalid, foreign, deleted or bot profiles confer no inherited rights; lookup failures fail closed.

Slack removal is handled through Slack's own UI and policy, then signed `app_uninstalled`/`tokens_revoked` handlers deactivate only the affected tenant's credentials. With app approval enabled, Slack limits removal to Workspace Owners and app managers. No local role inference substitutes for that policy.

Official installation/removal policy: [Add apps](https://slack.com/help/articles/202035138-Add-apps-to-your-Slack-workspace), [Remove apps](https://slack.com/help/articles/360003125231-Remove-apps-and-custom-integrations-from-your-workspace), [Manage app approval](https://slack.com/help/articles/222386767-Manage-app-approval-for-your-workspace). December 4 user request supersedes the previous owner/admin-only installation policy. Historical verification below predates this change; see PROGRESS.md for the current gate.

## Verification

- Pure role rules cover admin/owner/primary-owner flags, ordinary members, mismatched IDs/teams, inactive and bot profiles, malformed responses and missing flags. Retry unit tests cover pacing, caps and deadlines.
- Real replica-set authorization tests verify inherited admin checks and delegated-member management with audit, no implicit persistent grants, demotion on retry, failed/foreign lookups, unauthorized sessions and expired-proof rollback.
- Installation tests verify ordinary-member installation/reinstallation, invalid identity rejection, owner installation, failed identity lookups and preservation of encrypted credentials/settings/history.
- Real OAuth HTTP tests verify successful ordinary-member installation, state replay rejection, HTTP 403 for an inactive installer callback and unchanged active credentials. The signed setup/admin HTTP flow and existing tenant/revocation tests remain enabled.
- No live roles, app configuration, messages or credentials are changed by automated tests; they use isolated databases and fake Slack. The running sandbox and PR #87's checkout are preserved.

Official contracts checked: [Slack users.info](https://docs.slack.dev/reference/methods/users.info/) uses the existing `users:read` scope and exposes workspace role flags; [Bolt OAuth](https://docs.slack.dev/tools/bolt-js/concepts/authenticating-oauth/) and installed `@slack/oauth` callback types provide the installation store/failure hooks. No OAuth scopes or dependencies were added.

Final gate: `TEST_DB_MODE=docker MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true' npm run check` exit 0, 156 unit / 80 integration tests, 99.13% lines / 92.05% branches (`/tmp/yeti-slack-admin-check-docker.log`). Checked source/test SHA-256: `1e3a07ff9dc981724e6b3a1a9c5778a5f37dedcba60690e82d8eec2fe822b0eb`, based on main `c085c63`. Local native-memory full runs encountered replica startup/fixture-initialization timeouts (`/tmp/yeti-slack-admin-check.log`, `/tmp/yeti-slack-admin-check-final.log`); affected cases passed individually (`/tmp/yeti-slack-admin-startup-rerun.log`, `/tmp/yeti-slack-admin-queue-diagnostic.log`). The final gate used an isolated Docker project with the same MongoDB 8.0.30 and unchanged assertions/timeouts.

A read-only check using the existing sandbox installation and real Slack profile confirmed that `abobwhite` qualifies for inherited access while absent from the explicit designation list. No roles, configuration, credentials or live messages were changed. The existing running app was not switched to this worktree; the new policy takes effect when this branch is run/deployed.
