import type { App, BlockAction } from '@slack/bolt';
import { z } from 'zod';
import {
  actionBlock,
  button,
  plainText,
  plainTextSections,
  sectionBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText, formText } from '../../shared/slack-form-blocks.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import { requireMember } from '../workspace-foundation/members.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import type { ScoringPreview } from './scoring-preview-repository.ts';
import type { Season } from './season-repository.ts';
import type { createSeasonProvider } from './seasons.ts';

type LockPreview = {
  previewId: string;
  season: Pick<Season, 'selector' | 'label' | 'startDate' | 'endDate' | 'timezone' | 'locked'>;
  locked: boolean;
  activeEntries: number;
  archivedEntries: number;
  pendingDrafts: number;
  catchupRequired?: boolean;
  catchupImpact?: ScoringPreview['seasons'][number]['impact'];
};
export function seasonAdminHomeBlocks(seasons: Season[], requestedPage = 0) {
  const size = 50;
  const page = Math.min(
    Math.max(0, requestedPage),
    Math.max(0, Math.ceil(seasons.length / size) - 1),
  );
  const ordered = [...seasons].sort(
    (a, b) => a.startDate.localeCompare(b.startDate) || a.seasonId.localeCompare(b.seasonId),
  );
  return [
    sectionBlock('*Seasons*'),
    ...(seasons.length
      ? ordered.slice(page * size, (page + 1) * size).map((s) => ({
          ...sectionBlock(
            `*${escapeSlackText(s.label)}* | ${s.startDate} | ${s.endDate} | ${s.locked ? '🔒 Locked' : ''}`,
          ),
          accessory: button('Modify', 'yeti_settings_season', s.seasonId),
        }))
      : [sectionBlock('No seasons configured.')]),
    ...(seasons.length > size
      ? [
          sectionBlock(`Seasons page ${page + 1} of ${Math.ceil(seasons.length / size)}`),
          actionBlock(
            ...(page > 0
              ? [button('Previous seasons', 'yeti_seasons_page_previous', String(page - 1))]
              : []),
            ...(page + 1 < Math.ceil(seasons.length / size)
              ? [button('Next seasons', 'yeti_seasons_page_next', String(page + 1))]
              : []),
          ),
        ]
      : []),
    actionBlock(button('Add season', 'yeti_settings_seasons')),
  ];
}

export function seasonLockView(preview: LockPreview, page = 0) {
  const season = preview.season;
  const impact = preview.catchupImpact;
  const impactLines = impact
    ? [
        `Catch-up: ${impact.retainedEntries} retained (${impact.activeEntries} active) entries; attendance points ${impact.oldTotal} → ${impact.newTotal}.`,
        ...impact.pax.map(
          (p) =>
            `${p.userId}: points ${p.before.points} → ${p.after.points}; days ${p.before.days} → ${p.after.days}; rank ${p.before.rank} → ${p.after.rank}; patch ${p.before.patch ? 'earned' : 'pending'} → ${p.after.patch ? 'earned' : 'pending'}.`,
        ),
        ...impact.aos.map(
          (ao) =>
            `AO ${ao.aoId}: points ${ao.oldPoints} → ${ao.newPoints}; rank ${ao.oldRank} → ${ao.newRank}.`,
        ),
        ...impact.entries.map(
          (entry) =>
            `Entry ${entry.entryId} (${entry.status}): ${entry.oldPoints} → ${entry.newPoints} points.`,
        ),
      ]
    : [];
  const pages = Math.max(1, Math.ceil(impactLines.length / 12));
  const current = Math.min(Math.max(0, page), pages - 1);
  return {
    type: 'modal' as const,
    callback_id: 'yeti_season_confirm',
    notify_on_close: true,
    private_metadata: preview.previewId,
    title: plainText(preview.locked ? 'Lock season' : 'Unlock season'),
    close: plainText('Cancel'),
    submit: plainText(
      preview.locked
        ? 'Confirm lock'
        : preview.catchupRequired
          ? 'Unlock and catch up'
          : 'Confirm unlock',
    ),
    blocks: [
      sectionBlock(
        `${escapeSlackText(season.label)} (${escapeSlackText(season.selector)})\n${season.startDate}–${season.endDate} · ${escapeSlackText(season.timezone)} · Currently ${season.locked ? 'locked' : 'open'}`,
      ),
      sectionBlock(
        `${preview.activeEntries} active entries; ${preview.archivedEntries} archived entries; ${preview.pendingDrafts} pending drafts.\n${preview.locked ? 'Locking blocks all entry changes, including pending drafts. Pending drafts do not prevent confirmation.' : 'Unlocking permits entry changes. An outdated scoring policy requires the reviewed scoring catch-up workflow before reopening.'}`,
      ),
      ...(preview.catchupRequired
        ? [
            sectionBlock(
              'This locked season uses an older scoring policy. Confirming explicitly unlocks it and starts catch-up to the this season’s desired policy. Entry mutations and relocking stay fenced until publication completes. Review every impact page before confirming.',
            ),
            ...plainTextSections(
              [
                `Catch-up impact · page ${current + 1} of ${pages}`,
                ...impactLines.slice(current * 12, (current + 1) * 12),
              ].join('\n'),
            ),
            ...(pages > 1
              ? [
                  actionBlock(
                    ...(current > 0
                      ? [
                          button(
                            'Previous',
                            'yeti_season_page_previous',
                            JSON.stringify({ previewId: preview.previewId, page: current - 1 }),
                          ),
                        ]
                      : []),
                    ...(current + 1 < pages
                      ? [
                          button(
                            'Next',
                            'yeti_season_page_next',
                            JSON.stringify({ previewId: preview.previewId, page: current + 1 }),
                          ),
                        ]
                      : []),
                  ),
                ]
              : []),
          ]
        : []),
      formText(
        'reason',
        'Reason for this change',
        '',
        'Explain why you are changing the season status',
      ),
    ],
  };
}
export function seasonTransitionNotice(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (/SCORING_UPDATE_IN_PROGRESS/.test(code))
    return 'A scoring update is in progress. Season changes must wait until publication.';
  if (/PREVIEW_STALE|VERSION_CONFLICT/.test(code))
    return 'This preview is stale or expired. Reopen Home and request a fresh preview.';
  if (/POLICY_CATCHUP_REQUIRED/.test(code))
    return 'This season needs a reviewed scoring catch-up before unlock. The scoring application workflow must complete before entry changes reopen.';
  if (/FORBIDDEN/.test(code)) return 'Only a current Yeti Man admin can change season status.';
  if (/reason/.test(code)) return 'Enter a reason before confirming.';
  return 'The season was not changed. Reopen Home and review its current status before trying again.';
}
const noticeView = (message: string) => ({
  type: 'modal' as const,
  title: plainText('Season status'),
  close: plainText('Close'),
  blocks: [sectionBlock(message)],
});

/** Registered by composition; foundation owns neither this UI nor season persistence. */
export function registerSeasonHomeRuntime(options: {
  app: App;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  seasons: ReturnType<typeof createSeasonProvider>;
  operations: Pick<ReturnType<typeof createOperationRepository>, 'enqueue'>;
  publishOutcome: (
    context: WorkspaceContext,
    notice: string,
    action?: { id: string; startedAt: Date },
  ) => Promise<void>;
}) {
  const { app, contexts, seasons } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  app.options('yeti_season_preview', async ({ ack, body, options: query }) => {
    try {
      const context = await resolve(body.team?.id ?? '', body.user.id);
      await contexts.requireAdmin(context);
      const term = query.value.trim().toLowerCase();
      const seasons = (await options.seasons.listSeasons(context))
        .filter((season) => `${season.selector} ${season.label}`.toLowerCase().includes(term))
        .slice(0, 100);
      await ack({
        options: seasons.map((season) => ({
          text: plainText(
            `${season.selector} · ${season.locked ? 'Locked' : 'Open'} · ${season.startDate}–${season.endDate}`.slice(
              0,
              75,
            ),
          ),
          value: season.seasonId,
        })),
      });
    } catch {
      await ack({ options: [] });
    }
  });
  app.action<BlockAction>(/^yeti_season_(?:preview|edit_lock)$/, async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !('trigger_id' in body)) return;
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: noticeView('Loading season preview…'),
    });
    if (!opened.view?.id) return;
    try {
      const context = await resolve(body.team.id, body.user.id);
      await contexts.requireAdmin(context);
      await requireMember(context, body.user.id, client, contexts.assertActive);
      const action = body.actions[0];
      const seasonId = z
        .uuid()
        .parse(
          action && 'selected_option' in action
            ? action.selected_option?.value
            : action && 'value' in action
              ? action.value
              : undefined,
        );
      const season = (await seasons.listSeasons(context)).find((s) => s.seasonId === seasonId);
      if (!season) throw new Error('SEASON_NOT_FOUND');
      const preview = await seasons.previewSeasonLock(context, seasonId, !season.locked);
      await client.views.update({ view_id: opened.view.id, view: seasonLockView(preview) });
    } catch (error) {
      await client.views.update({
        view_id: opened.view.id,
        view: noticeView(seasonTransitionNotice(error)),
      });
    }
  });
  app.action<BlockAction>(/^yeti_season_page_(?:previous|next)$/, async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !body.view) return;
    try {
      const action = body.actions[0];
      const meta = z
        .object({ previewId: z.uuid(), page: z.number().int().nonnegative() })
        .parse(JSON.parse(action && 'value' in action ? (action.value ?? '') : ''));
      const context = await resolve(body.team.id, body.user.id);
      const preview = await seasons.inspectSeasonLockPreview(context, meta.previewId);
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: seasonLockView(preview, meta.page),
      });
    } catch (error) {
      await client.views.update({
        view_id: body.view.id,
        view: noticeView(seasonTransitionNotice(error)),
      });
    }
  });
  app.view(
    { callback_id: 'yeti_season_confirm', type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        const context = await resolve(body.team?.id ?? '', body.user.id);
        await seasons.cancelSeasonLock(context, view.private_metadata);
      } catch {
        app.logger.info('Stale season preview close was ignored.');
      }
    },
  );
  app.view('yeti_season_confirm', async ({ ack, body, view }) => {
    const reason = view.state.values.reason?.value?.value?.trim() ?? '';
    if (!reason) {
      await ack({
        response_action: 'errors',
        errors: { reason: 'Enter a reason before confirming.' },
      });
      return;
    }
    try {
      const context = await resolve(body.team?.id ?? '', body.user.id);
      await seasons.queueSeasonLock(
        context,
        view.private_metadata,
        reason,
        options.operations.enqueue,
      );
      // The durable worker publishes Home after commit; no view update competes with this HTTP response.
      await ack({ response_action: 'clear' });
    } catch (error) {
      await ack({ response_action: 'update', view: noticeView(seasonTransitionNotice(error)) });
    }
  });
  return async (job: Operation): Promise<HandlerResult> => {
    try {
      const request = await seasons.seasonLockRequest(job);
      const context = await resolve(job.teamId, request.actorUserId);
      if (context.regionId !== job.regionId) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      const outcome = await seasons.commitSeasonLockRequest(context, request._id);
      try {
        await options.publishOutcome(
          context,
          outcome.status === 'saved'
            ? outcome.outcome
            : seasonTransitionNotice(new Error(outcome.outcome)),
          { id: request._id, startedAt: request.createdAt },
        );
      } catch {
        app.logger.info('Season status outcome is available on the app Home tab.');
      }
      return {
        status: outcome.status === 'saved' ? 'succeeded' : 'failed',
        resultCode:
          outcome.status === 'saved' ? 'SEASON_STATUS_SAVED' : 'SEASON_STATUS_REQUIRES_REVIEW',
        resultRef: request._id,
      };
    } catch {
      return { status: 'pending', resultCode: 'SEASON_STATUS_RETRY', retryAfterMs: 1000 };
    }
  };
}
