import type { App, BlockAction } from '@slack/bolt';
import type { ModalView } from '@slack/types';
import { z } from 'zod';
import { plainText } from '../../shared/slack-blocks.ts';
import type { AdminEntries } from '../entry-ledger/admin-entries.ts';
import type { AdminQuery } from '../entry-ledger/admin-entry-rules.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import { type createBrowserState, reopenBrowser } from './browser-state.ts';
import { browserDetail, browserError, browserView, lifecycleView } from './browser-view.ts';
import { privateStatusView } from './editor.ts';
import type { createManualCapture } from './manual-command.ts';

const targetSchema = z.object({ stateId: z.uuid(), entryId: z.uuid() });
const confirmationSchema = targetSchema.extend({
  expectedVersion: z.number().int().positive(),
  action: z.enum(['archive', 'restore']),
  operationKey: z.string().min(1).max(200),
});
export function registerAdminBrowser(options: {
  app: App;
  ledger: AdminEntries;
  states: ReturnType<typeof createBrowserState>;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  requireAdmin(c: WorkspaceContext): Promise<void>;
  capture: ReturnType<typeof createManualCapture>;
  openNation(
    c: WorkspaceContext,
    entryId: string,
    client: App['client'],
    viewId: string,
  ): Promise<void>;
  enqueue: ReturnType<typeof createOperationRepository>['enqueue'];
  publish(
    c: WorkspaceContext,
    outcome?: { message: string; action: { id: string; startedAt: Date } },
  ): Promise<void>;
  labels(c: WorkspaceContext, ids: readonly string[]): Promise<{ userId: string; label: string }[]>;
}) {
  const { app, ledger, states } = options;
  async function resolve(team: string, user: string) {
    const c = await options.resolve(team, user);
    await options.requireAdmin(c);
    return c;
  }
  async function render(c: WorkspaceContext, query: AdminQuery, cursor?: string) {
    let list = await ledger.list(c, query, cursor);
    if (cursor && !list.rows.length && list.total > 0) {
      cursor = undefined;
      list = await ledger.list(c, query);
    }
    const state = await states.save(c, list.query, cursor);
    return browserView(state, list);
  }
  app.action<BlockAction>(
    /^yeti_browser_(?:open|season|ao|pax|status|sort|clear|continue|back|detail|modify|lifecycle)$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id || !body.trigger_id) return;
      const a = body.actions[0];
      if (!a) return;
      let viewId = body.view?.id;
      let pushed = false;
      if (a.action_id === 'yeti_browser_open') {
        const opened = await client.views.open({
          trigger_id: body.trigger_id,
          view: privateStatusView('Loading entries…'),
        });
        viewId = opened.view?.id;
      }
      if (['yeti_browser_modify', 'yeti_browser_lifecycle'].includes(a.action_id)) {
        const child = await client.views.push({
          trigger_id: body.trigger_id,
          view: { ...privateStatusView('Loading entry…'), close: plainText('Back') },
        });
        viewId = child.view?.id;
        pushed = true;
      }
      if (!viewId) return;
      try {
        const c = await resolve(body.team.id, body.user.id);
        const action = a.action_id;
        let view: ModalView;
        if (action === 'yeti_browser_open') {
          const latest = await states.latest(c);
          view = await reopenBrowser(latest, (query, cursor) => render(c, query, cursor));
        } else {
          const value = 'value' in a ? a.value : undefined;
          if (
            action === 'yeti_browser_detail' ||
            action === 'yeti_browser_modify' ||
            action === 'yeti_browser_lifecycle'
          ) {
            const target = targetSchema.parse(JSON.parse(value ?? ''));
            const state = await states.get(c, target.stateId);
            const detail = await ledger.detail(c, target.entryId);
            if (action === 'yeti_browser_detail') view = browserDetail(state, detail);
            else {
              if (detail.season.locked) throw new Error('SEASON_LOCKED');
              if (detail.season.pendingScoringOperationId)
                throw new Error('SCORING_UPDATE_IN_PROGRESS');
              if (action === 'yeti_browser_lifecycle')
                view = lifecycleView(state._id, detail, `lifecycle:${crypto.randomUUID()}`);
              else if (detail.entry.nationReference) {
                await options.openNation(c, target.entryId, client, viewId);
                return;
              } else
                view = (await options.capture.modify(c, target.entryId, 'admin-browser', client))
                  .view;
            }
          } else {
            const state = await states.get(c, body.view?.private_metadata ?? value ?? '');
            let query: AdminQuery = { ...state.query };
            let cursor: string | undefined;
            if (action === 'yeti_browser_continue') {
              const next = z
                .object({ stateId: z.uuid(), cursor: z.uuid() })
                .parse(JSON.parse(value ?? ''));
              if (next.stateId !== state._id) throw new Error('BROWSER_EXPIRED');
              cursor = next.cursor;
            } else if (action === 'yeti_browser_clear') {
              delete query.aoId;
              delete query.paxUserId;
            } else if (action !== 'yeti_browser_back' && action !== 'yeti_browser_refresh') {
              const selected = z
                .string()
                .min(1)
                .parse('selected_option' in a ? a.selected_option?.value : undefined);
              const field = action.replace('yeti_browser_', '');
              if (field === 'ao') {
                if (selected === 'all') delete query.aoId;
                else query.aoId = selected;
              } else if (field === 'pax') {
                if (selected === 'all') delete query.paxUserId;
                else query.paxUserId = selected;
              } else query = { ...query, [field]: selected };
            }
            view = await render(c, query, cursor);
          }
        }
        await client.views.update({
          view_id: viewId,
          ...(!pushed && a.action_id !== 'yeti_browser_open' && body.view?.hash
            ? { hash: body.view.hash }
            : {}),
          view,
        });
      } catch (error) {
        app.logger.info('Admin browser action requires current state and access.');
        await client.views.update({
          view_id: viewId,
          view: {
            ...privateStatusView(browserError(error), 'error'),
            ...(pushed ? { close: plainText('Back') } : {}),
          },
        });
      }
    },
  );
  app.view('yeti_browser_detail_view', async ({ ack, body, view }) => {
    let restored: ModalView;
    try {
      const c = await resolve(body.team?.id ?? '', body.user.id);
      const state = await states.get(c, view.private_metadata);
      restored = await reopenBrowser(state, (query, cursor) => render(c, query, cursor));
    } catch (error) {
      restored = privateStatusView(browserError(error), 'error');
    }
    // With processBeforeResponse, a placeholder ack would arrive after views.update
    // and overwrite the finished list. Return one authoritative view instead.
    await ack({ response_action: 'update', view: restored });
  });
  app.options(/^yeti_browser_(?:season|ao|pax)$/, async ({ ack, body, options: query }) => {
    try {
      const c = await resolve(body.team?.id ?? '', body.user.id);
      if (!body.view) throw new Error('BROWSER_EXPIRED');
      await states.get(c, body.view.private_metadata);
      const ids = await ledger.identities(c);
      const field = body.action_id.replace('yeti_browser_', '');
      let choices: { value: string; label: string }[];
      if (field === 'season')
        choices = [
          { value: 'all', label: 'All seasons' },
          ...ids.seasons.map((s) => ({ value: s.seasonId, label: s.label })),
        ];
      else if (field === 'ao') choices = [{ value: 'all', label: 'All AOs' }, ...ids.aos];
      else {
        const labels = await options.labels(c, ids.pax);
        choices = [
          { value: 'all', label: 'All PAX' },
          ...ids.pax.map((id) => ({
            value: id,
            label: labels.find((x) => x.userId === id && x.label !== id)?.label ?? 'Former PAX',
          })),
        ];
      }
      const term = query.value.trim().toLowerCase();
      await ack({
        options: choices
          .filter((x) => x.label.toLowerCase().includes(term))
          .slice(0, 100)
          .map((x) => ({
            text: { type: 'plain_text' as const, text: x.label.slice(0, 75) },
            value: x.value,
          })),
      });
    } catch {
      await ack({ options: [] });
    }
  });
  app.view('yeti_browser_confirm', async ({ ack, body, view }) => {
    const reason = view.state.values.reason?.value?.value?.trim() ?? '';
    if (!reason) {
      await ack({
        response_action: 'errors',
        errors: { reason: 'Enter a reason before confirming.' },
      });
      return;
    }
    try {
      const c = await resolve(body.team?.id ?? '', body.user.id);
      const { stateId, ...command } = confirmationSchema.parse(JSON.parse(view.private_metadata));
      await states.get(c, stateId);
      await ledger.queue(c, { ...command, reason }, options.enqueue);
      await ack({ response_action: 'clear' });
      try {
        await options.publish(c);
      } catch {
        app.logger.info('Queued entry outcome will refresh Home after processing.');
      }
    } catch (error) {
      await ack({ response_action: 'errors', errors: { reason: browserError(error) } });
    }
  });
  app.view({ callback_id: 'yeti_browser_confirm', type: 'view_closed' }, async ({ ack }) => {
    await ack();
  });
  return async (job: Operation): Promise<HandlerResult> => {
    const request = await ledger.request(job.teamId, job.regionId, job.payloadRef);
    const action = { id: request._id, startedAt: request.createdAt };
    try {
      const c = await resolve(job.teamId, request.actorUserId);
      if (c.regionId !== job.regionId || job.operationKey !== request.operationKey)
        throw new Error('NOT_FOUND_OR_FORBIDDEN');
      await ledger.transition(c, request);
      await options.publish(c, {
        action,
        message:
          request.action === 'archive'
            ? 'Entry archived. Its points are excluded. Manage Entries retains your filters.'
            : 'Entry restored. Its points are included. Manage Entries retains your filters.',
      });
      return {
        status: 'succeeded',
        resultCode: 'ENTRY_LIFECYCLE_SAVED',
        resultRef: request.entryId,
      };
    } catch (error) {
      if (error instanceof Error && /VERSION|FORBIDDEN|LOCKED|SCORING_UPDATE/.test(error.message)) {
        try {
          const c = await options.resolve(job.teamId, request.actorUserId);
          await options.publish(c, {
            action,
            message: `Entry change failed. ${browserError(error)}`,
          });
        } catch {
          /* Revoked access receives no private data. */
        }
        return { status: 'failed', resultCode: 'ENTRY_LIFECYCLE_REQUIRES_REVIEW' };
      }
      return { status: 'pending', resultCode: 'ENTRY_LIFECYCLE_RETRY', retryAfterMs: 1500 };
    }
  };
}
