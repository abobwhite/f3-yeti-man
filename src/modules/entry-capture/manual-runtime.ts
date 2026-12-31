import type { App, SlackViewMiddlewareArgs, ViewSubmitAction } from '@slack/bolt';
import { z } from 'zod';
import { timeSuggestions } from '../../shared/clock-times.ts';
import { localizeSlackCommand, slackCommand } from '../../shared/slack-command.ts';
import type { Entry } from '../entry-ledger/entries.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { Operation } from '../workspace-foundation/operations.ts';
import { setupRequiredMessage } from '../workspace-foundation/setup-status.ts';
import type { createTenantSlackClients } from '../workspace-foundation/tenant-slack.ts';
import type { createDraftRepository, EntryDraft } from './drafts.ts';
import {
  editorErrorMessage,
  privateStatusView,
  readMetadata,
  retainedEditorError,
} from './editor.ts';
import type { createManualCapture } from './manual-command.ts';
import { captureHelp, manualCommandKind } from './manual-command.ts';
import { editCommandId, registerModifyHandlers } from './modify-runtime.ts';
import type { createSummaryRuntime } from './summary-runtime.ts';

export function registerManualCapture(options: {
  app: App;
  appId: string;
  capture: ReturnType<typeof createManualCapture>;
  drafts: ReturnType<typeof createDraftRepository>;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  configuration: ReturnType<typeof createConfigurationProvider>;
  tenantSlack: ReturnType<typeof createTenantSlackClients>;
  summaries: ReturnType<typeof createSummaryRuntime>;
  browserChanged?(
    context: WorkspaceContext,
    saved?: { entry: Entry; action: { id: string; startedAt: Date } },
  ): Promise<void>;
  reportCommand?(
    context: WorkspaceContext,
    text: string,
    channelId: string,
    respond: (message: {
      text: string;
      blocks?: import('@slack/types').KnownBlock[];
    }) => Promise<unknown>,
  ): Promise<boolean>;
  openNationResult?(
    context: WorkspaceContext,
    operationId: string | undefined,
    triggerId: string,
    client: App['client'],
  ): Promise<void>;
  openNation?(
    context: WorkspaceContext,
    entryId: string,
    client: App['client'],
    viewId: string,
  ): Promise<void>;
}) {
  const { app, capture } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    options.contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  const openModification = registerModifyHandlers({
    app,
    capture,
    resolve,
    openNation: options.openNation,
  });
  async function openRecovery(
    context: WorkspaceContext,
    draftId: string,
    triggerId: string,
    client: App['client'],
  ) {
    const opened = await client.views.open({
      trigger_id: triggerId,
      view: privateStatusView('Opening your private draft…'),
    });
    if (!opened.view?.id) return;
    try {
      const view = await capture.resume(context, draftId, client);
      await client.views.update({ view_id: opened.view.id, view });
    } catch (error) {
      await client.views.update({
        view_id: opened.view.id,
        view: privateStatusView(
          editorErrorMessage(error instanceof Error ? error.message : 'SAVE_FAILED'),
          'error',
        ),
      });
    }
  }
  app.action('yeti_entry_resume', async ({ ack, body, client }) => {
    await ack();
    try {
      if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
      const source = z
        .object({
          container: z.object({
            type: z.literal('message'),
            channel_id: z.string().regex(/^D[A-Z0-9]+$/),
          }),
          channel: z.object({ id: z.string() }),
          actions: z.array(z.object({ value: z.uuid() })).length(1),
        })
        .parse(body);
      if (source.channel.id !== source.container.channel_id) return;
      const context = await resolve(body.team.id, body.user.id);
      await openRecovery(context, source.actions[0].value, body.trigger_id, client);
    } catch {
      app.logger.info('Private draft recovery requires a valid receipt and current actor access.');
    }
  });

  app.command(slackCommand(), async ({ ack, command, client, respond }) => {
    await ack();
    const context = await resolve(command.team_id, command.user_id);
    const status = await options.configuration.getSetupStatus(context);
    const kind = manualCommandKind(command.text);
    if (kind === 'configure') {
      let admin = true;
      try {
        await options.contexts.requireAdmin(context);
      } catch {
        admin = false;
      }
      await respond({
        response_type: 'ephemeral',
        text: admin
          ? 'Open the app Home tab to review and confirm setup.'
          : `Only a Slack workspace owner/admin or a designated Yeti Man admin can configure setup.\n${setupRequiredMessage(status)}`,
      });
      return;
    }
    if (!status.ready) {
      await respond({ response_type: 'ephemeral', text: setupRequiredMessage(status) });
      return;
    }
    if (
      await options.reportCommand?.(context, command.text, command.channel_id, (message) =>
        respond({ response_type: 'ephemeral', ...message }),
      )
    )
      return;
    try {
      if (
        command.text.trim().split(/\s+/)[0]?.toLowerCase() === 'nation' &&
        options.openNationResult
      ) {
        const parts = command.text.trim().split(/\s+/);
        if (parts.length > 2) throw new Error('NATION_OPERATION_REQUIRED');
        await options.openNationResult(context, parts[1], command.trigger_id, client);
        return;
      }
      if (command.text.trim().split(/\s+/)[0]?.toLowerCase() === 'resume') {
        const parts = command.text.trim().split(/\s+/);
        if (parts.length > 2) throw new Error('DRAFT_ID_REQUIRED');
        const draftId = parts[1] ?? (await options.drafts.latestSubmitted(context))?._id;
        if (!draftId) throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
        await openRecovery(context, draftId, command.trigger_id, client);
        return;
      }
      const entryId = editCommandId(command.text);
      if (entryId) {
        await openModification(context, entryId, command.channel_id, command.trigger_id, client);
        return;
      }
    } catch {
      await respond({
        response_type: 'ephemeral',
        text: localizeSlackCommand(
          'Use /yeti edit <entry ID>. Find the ID on the saved summary. Use /yeti resume to check your latest save, or /yeti resume <draft ID> for a specific retained proposal.',
        ),
      });
      return;
    }
    if (kind === 'help') {
      await respond({ response_type: 'ephemeral', text: localizeSlackCommand(captureHelp) });
      return;
    }
    const opened = await client.views.open({
      trigger_id: command.trigger_id,
      view: privateStatusView('Loading your private entry…'),
    });
    if (!opened.view?.id) return;
    try {
      const { view } = await capture.open(context, command.channel_id, client);
      await client.views.update({ view_id: opened.view.id, view });
    } catch (error) {
      await client.views.update({
        view_id: opened.view.id,
        view: privateStatusView(
          editorErrorMessage(error instanceof Error ? error.message : 'OPEN_FAILED'),
          'error',
        ),
      });
    }
  });
  app.options('manual_field', async ({ ack, body }) => {
    let choices: ReturnType<typeof timeSuggestions> = [];
    try {
      if (body.type === 'block_suggestion' && body.team?.id && body.view) {
        const context = await resolve(body.team.id, body.user.id);
        const meta = readMetadata(body.view.private_metadata);
        const draft = await options.drafts.get(context, meta.id);
        if (
          draft.status === 'editing' &&
          draft.version === meta.version &&
          draft.expiresAt > new Date() &&
          body.block_id === `time_${draft.timeGeneration}`
        ) {
          const config = await options.configuration.assertConfigured(context);
          choices = timeSuggestions(body.value, draft.values.localStartTime, config.timezone);
        }
      }
    } catch {
      /* Expired, stale and unavailable forms receive no suggestions. */
    }
    await ack({ options: choices });
  });
  app.action('manual_field', async ({ ack, body, client }) => {
    await ack();
    if (!('view' in body) || !body.view || !('actions' in body) || !body.team?.id) return;
    try {
      const context = await resolve(body.team.id, body.user.id);
      const metadata = readMetadata(body.view.private_metadata);
      const view = await capture.change(
        context,
        metadata.id,
        metadata.version,
        body.view.state.values,
        body.actions[0].block_id,
      );
      await client.views.update({ view_id: body.view.id, hash: body.view.hash, view });
    } catch (error) {
      try {
        const context = await resolve(body.team.id, body.user.id);
        const metadata = readMetadata(body.view.private_metadata);
        const current = await options.drafts.get(context, metadata.id);
        if (current.status !== 'editing' || current.version !== metadata.version) return;
        const view = await capture.recover(
          context,
          metadata.id,
          metadata.version,
          error instanceof Error ? error.message : 'INVALID_ENTRY',
          body.view.state.values,
        );
        await client.views.update({ view_id: body.view.id, hash: body.view.hash, view });
      } catch (recoveryError) {
        try {
          await client.views.update({
            view_id: body.view.id,
            hash: body.view.hash,
            view: retainedEditorError(
              body.view,
              recoveryError instanceof Error ? recoveryError.message : 'SAVE_FAILED',
            ),
          });
        } catch {
          app.logger.info('Private entry refresh requires current form state and access.');
        }
      }
    }
  });
  app.action('yeti_manual_review', async ({ ack, body, client }) => {
    await ack();
    if (!('view' in body) || !body.view || !body.team?.id) return;
    try {
      const context = await resolve(body.team.id, body.user.id);
      const metadata = readMetadata(body.view.private_metadata);
      let view: Awaited<ReturnType<typeof capture.recover>>;
      try {
        view = await capture.review(context, metadata.id, metadata.version, body.view.state.values);
      } catch (error) {
        view = await capture.recover(
          context,
          metadata.id,
          metadata.version,
          error instanceof Error ? error.message : 'SAVE_FAILED',
          body.view.state.values,
        );
      }
      await client.views.update({ view_id: body.view.id, hash: body.view.hash, view });
    } catch (error) {
      try {
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: retainedEditorError(
            body.view,
            error instanceof Error ? error.message : 'SAVE_FAILED',
          ),
        });
      } catch {
        app.logger.info('Private entry review requires current form state and access.');
      }
    }
  });
  app.action('yeti_manual_recover', async ({ ack, body, client }) => {
    await ack();
    if (!('view' in body) || !body.view || !body.team?.id) return;
    try {
      const context = await resolve(body.team.id, body.user.id);
      const metadata = readMetadata(body.view.private_metadata);
      const view = await capture.recover(
        context,
        metadata.id,
        metadata.version,
        'REVIEW_CURRENT_ENTRY',
        undefined,
        true,
      );
      await client.views.update({ view_id: body.view.id, hash: body.view.hash, view });
    } catch (error) {
      try {
        let recovery: { _id: string; version: number } | undefined;
        try {
          const metadata = readMetadata(body.view.private_metadata);
          recovery = { _id: metadata.id, version: metadata.version };
        } catch {
          /* Invalid metadata cannot supply a retry target. */
        }
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: privateStatusView(
            editorErrorMessage(error instanceof Error ? error.message : 'SAVE_FAILED'),
            'error',
            recovery,
          ),
        });
      } catch {
        app.logger.info('Private entry recovery requires current workspace access.');
      }
    }
  });
  const submit = async ({ ack, body, view }: SlackViewMiddlewareArgs<ViewSubmitAction>) => {
    try {
      const context = await resolve(body.team?.id ?? '', body.user.id);
      const metadata = readMetadata(view.private_metadata);
      if (view.callback_id === 'yeti_manual_review_submit') {
        await ack({
          response_action: 'update',
          view: await capture.review(context, metadata.id, metadata.version, view.state.values),
        });
        return;
      }
      await capture.submit(
        context,
        metadata.id,
        metadata.version,
        view.state.values,
        view.id,
        'private-receipt',
      );
      await ack({ response_action: 'clear' });
    } catch (error) {
      const code = error instanceof Error ? error.message : 'INVALID_ENTRY';
      try {
        const context = await resolve(body.team?.id ?? '', body.user.id);
        const metadata = readMetadata(view.private_metadata);
        await ack({
          response_action: 'update',
          view: await capture.recover(
            context,
            metadata.id,
            metadata.version,
            code,
            view.state.values,
          ),
        });
      } catch {
        // Identical block/action IDs preserve Slack's existing private input state.
        // No stored draft is exposed when the actor's current access cannot be resolved.
        await ack({ response_action: 'update', view: retainedEditorError(view, code) });
      }
    }
  };
  for (const callbackId of ['yeti_manual_submit', 'yeti_manual_review_submit']) {
    app.view({ callback_id: callbackId, type: 'view_submission' }, submit);
    app.view({ callback_id: callbackId, type: 'view_closed' }, async ({ ack, body, view }) => {
      await ack();
      const context = await resolve(body.team?.id ?? '', body.user.id);
      const metadata = readMetadata(view.private_metadata);
      await capture.cancel(context, metadata.id, metadata.version);
      await options.browserChanged?.(context);
    });
  }
  async function update(
    context: WorkspaceContext,
    viewId: string | undefined,
    view:
      | ReturnType<typeof privateStatusView>
      | ReturnType<typeof import('./editor.ts').editorView>,
    expected?: EntryDraft,
  ) {
    if (!viewId || expected?.resultDelivery === 'private-receipt') return;
    try {
      const token = await options.tenantSlack.token(context.teamId);
      let hash: string | undefined;
      if (expected) {
        const current = await options.drafts.get(context, expected._id);
        if (current.version !== expected.version || current.operationKey !== expected.operationKey)
          return;
        hash = current.resultViewHash;
        // Consume the sole hashless pending -> result transition before contacting Slack.
        // A crash or missing Slack response must fail closed, never overwrite an exposed editor.
        if (!hash && !(await options.drafts.claimResultView(context, current))) return;
      }
      const result = await app.client.views.update({
        token,
        view_id: viewId,
        ...(hash ? { hash } : {}),
        view,
      });
      if (expected && result.view?.hash)
        await options.drafts.recordResultViewHash(context, expected, result.view.hash);
    } catch {
      app.logger.info('Private entry result retained; original modal is unavailable.');
    }
  }
  return async (job: Operation): Promise<HandlerResult> => {
    const actor = await options.drafts.operationActor(job.teamId, job.regionId, job.payloadRef);
    const context = await resolve(job.teamId, actor);
    if (context.regionId !== job.regionId)
      return { status: 'failed', resultCode: 'DRAFT_TENANT_MAPPING_CHANGED' };
    try {
      const result = await capture.process(
        context,
        job.payloadRef,
        job.operationKey,
        await options.tenantSlack.channels(context),
      );
      if (result.draft.originChannelId === 'admin-browser')
        await options.browserChanged?.(context, {
          entry: result.entry,
          action: {
            id: result.draft.operationKey ?? result.draft._id,
            startedAt: result.draft.submittedAt ?? result.draft.createdAt,
          },
        });
      if (!result.duplicate) await options.summaries.delivery.deliver(context, job.operationKey);
      const confirmation = await options.summaries.delivery.confirmation(
        context,
        result.entry.entryId,
      );
      const text = result.duplicate
        ? result.entry.status === 'archived'
          ? `An archived entry already exists for this workout. No new credit was awarded.\n${confirmation.text.replace('Saved.', '').replace('Saved;', 'Summary:')}`
          : `An entry already exists for this workout. Use Modify on its saved summary. No attendance was replaced.\n${confirmation.text.replace('Saved.', '').replace('Saved;', 'Summary:')}`
        : confirmation.text;
      const latest = await options.drafts.get(context, job.payloadRef);
      if (latest.version !== result.draft.version || latest.status !== result.draft.status)
        return { status: 'succeeded', resultCode: 'DRAFT_RESULT_SUPERSEDED' };
      if (result.duplicate && result.entry.status === 'archived') {
        await update(
          context,
          result.draft.viewId,
          privateStatusView(text, 'error', result.draft),
          result.draft,
        );
      } else if (result.duplicate) {
        const reopened = await capture.reopen(context, result.draft._id);
        await update(context, result.draft.viewId, reopened.view, result.draft);
      } else await update(context, result.draft.viewId, privateStatusView(text), result.draft);
      if (confirmation.text.includes('pending'))
        return {
          status: 'pending',
          resultCode: 'ENTRY_COMMITTED_SUMMARY_PENDING',
          retryAfterMs: 1500,
        };
      return {
        status: 'succeeded',
        resultCode: result.duplicate ? 'ENTRY_ALREADY_EXISTS' : 'ENTRY_COMMITTED',
        resultRef: result.entry.entryId,
      };
    } catch {
      const draft = await options.drafts.get(context, job.payloadRef);
      if (draft.status === 'cancelled')
        return { status: 'succeeded', resultCode: 'DRAFT_RESULT_SUPERSEDED' };
      if (draft.operationKey && draft.operationKey !== job.operationKey)
        return { status: 'succeeded', resultCode: 'DRAFT_RESULT_SUPERSEDED' };
      if (draft.status === 'queued' || draft.status === 'saved') {
        await update(
          context,
          draft.viewId,
          privateStatusView(
            draft.status === 'saved'
              ? 'Your entry is committed. Its Slack summary is pending; delivery will retry automatically. Your proposed inputs are retained privately.'
              : 'The save is still awaiting confirmation and will retry automatically. Your full proposed input is retained privately; do not submit another entry while this Save is processing.',
            draft.status === 'queued' ? 'error' : undefined,
            draft,
          ),
          draft,
        );
        return { status: 'pending', resultCode: 'ENTRY_COMMIT_RETRY', retryAfterMs: 1000 };
      }
      try {
        const reopened = await capture.reopen(context, draft._id);
        await update(context, draft.viewId, reopened.view, draft);
      } catch {
        await update(
          context,
          draft.viewId,
          privateStatusView(
            localizeSlackCommand(
              'Setup changed or is incomplete. Your proposed values are retained privately; open /yeti configure before retrying.',
            ),
            'error',
            draft,
          ),
          draft,
        );
      }
      return { status: 'failed', resultCode: 'ENTRY_VALIDATION_REQUIRES_REVIEW' };
    }
  };
}
