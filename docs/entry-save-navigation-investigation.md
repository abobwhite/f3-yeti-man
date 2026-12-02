# Entry save dismissal and navigation investigation

Status: the user approved the immediate-close fallback below for [#92](https://github.com/abobwhite/f3-yeti-man/issues/92) on December 2, 2026. This investigation records that direction; runtime behavior is unchanged. Implement it after the #91 pull request is reviewed and approved, following the repository's dependent-issue rule.

## Supported platform behavior

Slack permits app-initiated modal closure only in the acknowledgement of a `view_submission`, within three seconds. An empty acknowledgement closes the submitted view; `response_action: clear` closes the stack. `views.update` replaces an open view's content and cannot later close it. A new modal requires a fresh, short-lived user interaction trigger. [Modal lifecycle and closing views](https://docs.slack.dev/surfaces/modals/)

Slack's deep-link guide documents URLs that users follow into Slack destinations, including desktop and mobile clients. It supplies no operation that navigates an existing user's client from a server-side submission acknowledgement or worker. Therefore automatic navigation from this save lifecycle has no documented supported implementation; this is an inference from the documented interfaces, not a cross-client runtime demonstration. [Deep linking](https://docs.slack.dev/interactivity/deep-linking/)

The interaction response must be HTTP 200 within three seconds. A `response_url` publishes a message; it is not a browser redirect or a command to move the submitting user's Slack client. [Handling user interaction](https://docs.slack.dev/interactivity/handling-user-interaction/)

## Current lifecycle

Both manual Save and Modify submit through `yeti_manual_submit` in [manual-runtime.ts](../src/modules/entry-capture/manual-runtime.ts). `capture.submit` in [manual-command.ts](../src/modules/entry-capture/manual-command.ts) stores the submitted full state and queues an operation transactionally. The acknowledgement replaces the editor with an explicitly pending view; it does not confirm credit.

The durable worker subsequently reauthorizes, applies ledger/configuration/season/version fences, saves using the operation receipt, and attempts summary delivery. [summary-delivery.ts](../src/modules/entry-capture/summary-delivery.ts) computes confirmation from the current canonical message location. A committed entry with unavailable Slack rendering remains saved with publication pending. The worker can replace the pending modal using `views.update`, but its original acknowledgement window has already ended. A moved AO summary must continue resolving its current destination rather than reusing the command's origin channel.

## Reviewable alternatives

| Alternative | User experience | Tradeoff |
|---|---|---|
| Preserve the current asynchronous modal lifecycle | Save shows pending, then confirmed result or the recoverable #91 editor. The user follows the canonical entry link when wanted. | Preserves error recovery and truthful completion; still needs a user action to leave/navigate. This is the available baseline. |
| Close immediately after durable queue acceptance, then send an actor-private receipt | Save closes immediately while explicitly still pending; a later private receipt links the canonical entry, or offers recovery of the retained draft after rejection. | Closure occurs before success, asynchronous failures cannot reopen the original modal automatically, and navigation still needs a link click. Requires approval of those changed semantics and a durable private receipt/recovery design. |
| Attempt synchronous commit before acknowledgement | Only a save confirmed within the acknowledgement budget could close at success; slower saves retain a pending view. | Cannot guarantee closure for all saves or automatic navigation. Slack/network/database delays still need the durable fallback. Adds complexity without meeting the requested guarantee. |

Approved direction: close immediately after durable queue acceptance, explicitly before confirmed success, and deliver a durable actor-private success receipt or error-recovery path later. The receipt must resolve the latest canonical entry destination; rejection recovery must retain all proposed inputs and repeat current authorization, expiry and review checks. This approval accepts that automatic navigation remains unavailable. The later implementation must not label queued work saved or turn publication failure into save failure.

## Remaining implementation and acceptance work

After #91 review/approval, implement the approved fallback with unit and signed HTTP/real MongoDB tests for queue-versus-commit semantics, durable private receipts, rejection recovery with all inputs, replay, slow saves, publication retries and canonical relocation. Validate actual desktop, web and mobile behavior from an AO and a different origin channel. #92 runtime implementation and these live checks remain pending. The user's current sandbox cannot be reconfigured for this work; a separate F3 workspace is being arranged for live verification.
