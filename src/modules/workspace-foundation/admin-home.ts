import type { App, BlockAction } from '@slack/bolt';
import { z } from 'zod';
import {
  actionBlock,
  button,
  inputBlock,
  modalErrorBlock,
  plainText,
  sectionBlock,
} from '../../shared/slack-blocks.ts';
import type { AdminSettingsDraft, AdminSettingsProvider } from './admin-settings.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from './context.ts';
import type { HandlerResult } from './dispatcher.ts';
import { requireMember } from './members.ts';
import type { createOperationRepository, Operation } from './operations.ts';
import type { createTenantSlackClients } from './tenant-slack.ts';

export function adminSettingsHomeBlocks() {
  return [actionBlock(button('Manage admins', 'yeti_admins_open'))];
}
export function adminSettingsView(draft: AdminSettingsDraft, error?: string) {
  return {
    type: 'modal' as const,
    callback_id: 'yeti_admins_save',
    private_metadata: draft._id,
    notify_on_close: true,
    title: plainText('Yeti Man admins'),
    submit: plainText('Save'),
    close: plainText('Cancel'),
    blocks: [
      ...(error ? [modalErrorBlock(error)] : []),
      sectionBlock(
        'Slack workspace owners and admins already have Yeti Man admin access. Designate other local members here, regardless of their Slack role. Keep at least one designated admin.',
      ),
      inputBlock('admins', 'Designated admins', {
        type: 'multi_users_select' as const,
        action_id: 'value',
        initial_users: draft.adminUserIds,
        max_selected_items: 100,
      }),
    ],
  };
}
export function readAdminSelection(values: unknown): string[] {
  return z
    .object({ admins: z.object({ value: z.object({ selected_users: z.array(z.string()) }) }) })
    .parse(values).admins.value.selected_users;
}
export function adminSettingsError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'ADMIN_SAVE_PENDING')
    return 'Admin settings save is pending. Reopen Home to check its outcome.';
  if (message === 'FINAL_ADMIN_REQUIRED') return 'Keep at least one designated admin.';
  if (message === 'ADMIN_REVISION_CONFLICT')
    return 'Another admin changed these settings. Cancel and reopen Manage admins to review the current list.';
  if (message === 'ADMIN_DRAFT_EXPIRED')
    return 'This draft expired. Cancel and reopen Manage admins.';
  if (message === 'ADMIN_DRAFT_CLOSED')
    return 'This draft has already been saved or cancelled. Reopen Manage admins.';
  if (message.includes('eligible local'))
    return 'New admins must be active human members of this workspace.';
  return 'The admin change could not be saved. Check your admin access and selected members, then reopen Manage admins.';
}
export function registerAdminSettingsRuntime(options: {
  app: App;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  settings: AdminSettingsProvider;
  operations: Pick<ReturnType<typeof createOperationRepository>, 'enqueue'>;
  tenantSlack: Pick<ReturnType<typeof createTenantSlackClients>, 'channels'>;
  publishOutcome(context: WorkspaceContext, notice: string): Promise<void>;
}) {
  const { app, contexts, settings } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  app.action<BlockAction>('yeti_admins_open', async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !('trigger_id' in body)) return;
    // Open within Slack's trigger lifetime, then load the actor-bound draft.
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        title: plainText('Yeti Man admins'),
        close: plainText('Close'),
        blocks: [sectionBlock('Loading designated admins…')],
      },
    });
    if (!opened.view?.id) return;
    try {
      const c = await resolve(body.team.id, body.user.id);
      await requireMember(c, c.actorUserId, client, contexts.assertActive);
      await client.views.update({
        view_id: opened.view.id,
        view: await (async () => {
          const draft = await settings.open(c);
          return adminSettingsView(draft, draft.error);
        })(),
      });
    } catch (error) {
      await client.views.update({
        view_id: opened.view.id,
        view: {
          type: 'modal',
          title: plainText('Yeti Man admins'),
          close: plainText('Close'),
          blocks: [modalErrorBlock(adminSettingsError(error))],
        },
      });
    }
  });
  app.view('yeti_admins_save', async ({ ack, body, view }) => {
    try {
      const selected = readAdminSelection(view.state.values);
      const c = await resolve(body.team?.id ?? '', body.user.id);
      await settings.queue(c, view.private_metadata, selected, options.operations.enqueue);
      // processBeforeResponse defers this response until this listener returns. Do not
      // race a views.update against it; the durable worker reports the outcome on Home.
      await ack({ response_action: 'clear' });
    } catch (error) {
      await ack({ response_action: 'errors', errors: { admins: adminSettingsError(error) } });
    }
  });
  app.view(
    { callback_id: 'yeti_admins_save', type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        await settings.cancel(
          await resolve(body.team?.id ?? '', body.user.id),
          view.private_metadata,
        );
      } catch {
        app.logger.info('Stale admin settings close was ignored.');
      }
    },
  );
  return async (job: Operation): Promise<HandlerResult> => {
    try {
      let draft = await settings.forOperation(job);
      const c = await resolve(job.teamId, draft.actorUserId);
      if (c.regionId !== job.regionId) throw new Error('ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN');
      if (draft.status === 'queued') {
        try {
          draft = await settings.commit(
            c,
            draft._id,
            job.operationKey,
            await options.tenantSlack.channels(c),
          );
        } catch (error) {
          await settings.fail(c, draft._id, job.operationKey, adminSettingsError(error));
          draft = await settings.forOperation(job);
        }
      }
      const notice =
        draft.status === 'saved'
          ? 'Designated admins saved.'
          : `Admin settings were not saved. ${draft.error ?? 'Reopen Manage admins and review the proposal.'}`;
      await options.publishOutcome(c, notice);
      return {
        status: draft.status === 'saved' ? 'succeeded' : 'failed',
        resultCode:
          draft.status === 'saved' ? 'ADMIN_SETTINGS_SAVED' : 'ADMIN_SETTINGS_REQUIRES_REVIEW',
        resultRef: draft._id,
      };
    } catch {
      return { status: 'pending', resultCode: 'ADMIN_SETTINGS_RETRY', retryAfterMs: 1000 };
    }
  };
}
