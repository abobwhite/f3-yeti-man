import { setTimeout } from 'node:timers/promises';
import type { App, BlockAction } from '@slack/bolt';
import type { ModalView } from '@slack/types';
import { z } from 'zod';
import { displayWorkoutDate } from '../../shared/date-format.ts';
import {
  actionBlock,
  button,
  modalErrorBlock,
  plainText,
  sectionBlock,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import {
  type BackfillItem,
  backfillTemperature,
  type createSeasonBackfill,
} from './season-backfill.ts';

const kindSchema = z.enum(['weather', 'review']);
const metaSchema = z.object({
  runId: z.uuid(),
  page: z.number().int().nonnegative(),
  eventIds: z.array(z.number().int().positive()).max(60),
});
function modal(blocks: ModalView['blocks'], extra?: Partial<ModalView>): ModalView {
  return {
    type: 'modal',
    title: plainText('Season backfill'),
    close: plainText('Close'),
    blocks,
    ...extra,
  };
}

const reviewReasons: Record<string, string> = {
  ACTUAL_ATTENDANCE_INCOMPLETE: 'The posted attendance list is incomplete.',
  BACKFILL_ATTENDANCE_UNRESOLVED: 'Some attendees could not be matched to local Slack accounts.',
  BACKFILL_WEATHER_UNUSABLE: 'The saved F3 Nation App weather needs review.',
  NATION_BACKBLAST_CHANNEL_UNAVAILABLE:
    'The F3 Nation App could not verify the Backblast’s original channel.',
  NATION_WRITE_UNCERTAIN: 'The F3 Nation App weather save could not be confirmed.',
  F3_API_UNAVAILABLE: 'The F3 Nation App could not be reached.',
  SEASON_LOCKED: 'The season is locked.',
};

function workoutLabel(row: BackfillItem) {
  return `${row.aoName.slice(0, 44)} · ${displayWorkoutDate(row.target.localDate)} · ${row.startTime}`;
}

export function registerSeasonBackfillRuntime(options: {
  app: App;
  backfill: ReturnType<typeof createSeasonBackfill>;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
}) {
  const { app, backfill } = options;
  async function detail(context: WorkspaceContext, kind: z.infer<typeof kindSchema>, page: number) {
    const { run, rows, index, more } = await backfill.page(context, kind, page);
    if (!rows.length)
      return modal([
        sectionBlock(
          kind === 'weather'
            ? 'No workouts are waiting for temperatures.'
            : 'No workouts need review.',
        ),
      ]);
    if (kind === 'review') {
      const navigation = [
        ...(index ? [button('Previous', 'yeti_backfill_page', String(index - 1))] : []),
        ...(more ? [button('Next', 'yeti_backfill_page', String(index + 1))] : []),
      ];
      return modal([
        sectionBlock(
          'After updating attendance or checking the workout in the F3 Nation App, use Retry from Home.',
        ),
        ...rows.map((row) =>
          sectionBlock(
            `*${escapeSlackText(workoutLabel(row))}*\n${reviewReasons[row.reason ?? ''] ?? 'The workout or save needs another check.'}`,
          ),
        ),
        ...(navigation.length ? [actionBlock(...navigation)] : []),
      ]);
    }
    return modal(
      [
        sectionBlock(
          `Enter any missing temperatures in °F. Leave a workout blank to fill it in later. Times are in ${escapeSlackText(run.timezone)}.`,
        ),
        ...rows.map((row) =>
          textInputBlock(
            `temperature_${row.target.eventInstanceId}`,
            workoutLabel(row),
            '',
            false,
            true,
          ),
        ),
      ],
      {
        callback_id: 'yeti_backfill_temperatures',
        private_metadata: JSON.stringify({
          runId: run._id,
          page: index,
          eventIds: rows.map((row) => row.target.eventInstanceId),
        }),
        submit: plainText(more ? 'Save and continue' : 'Save temperatures'),
      },
    );
  }

  app.action<BlockAction>(
    /^yeti_backfill_(weather|review|retry|page|clear|history)$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id) return;
      const action = body.actions[0];
      if (!action) return;
      const kind = action.action_id.slice('yeti_backfill_'.length);
      if (kind === 'clear') {
        const context = await options.resolve(body.team.id, body.user.id);
        if ('value' in action && action.value)
          await backfill.clear(context, z.uuid().parse(action.value));
        return;
      }
      if (kind === 'retry') {
        await backfill.retry(await options.resolve(body.team.id, body.user.id));
        return;
      }
      const viewId =
        body.view?.id ??
        (
          await client.views.open({
            trigger_id: body.trigger_id,
            view: modal([sectionBlock('Loading workouts…')]),
          })
        ).view?.id;
      if (!viewId) return;
      try {
        const context = await options.resolve(body.team.id, body.user.id);
        if (kind === 'history') {
          const summary = await backfill.summary(context);
          await client.views.update({
            view_id: viewId,
            view: modal(
              summary ? backfillResultBlocks(summary) : [sectionBlock('No season import has run.')],
            ),
          });
          return;
        }
        const page = kind === 'page' && 'value' in action ? Number(action.value) : 0;
        const view = await detail(
          context,
          kindSchema.parse(kind === 'page' ? 'review' : kind),
          page,
        );
        await client.views.update({ view_id: viewId, view });
      } catch {
        await client.views.update({
          view_id: viewId,
          view: modal([
            modalErrorBlock(
              'The backfill could not be loaded. Reopen it from Admin Home to retry.',
            ),
          ]),
        });
      }
    },
  );
  app.view('yeti_backfill_temperatures', async ({ ack, body, view, client }) => {
    const restore = (message: string) =>
      modal([modalErrorBlock(message), ...view.blocks.filter((block) => block.type !== 'alert')], {
        submit: plainText(view.submit?.text ?? 'Save temperatures'),
        callback_id: view.callback_id,
        private_metadata: view.private_metadata,
      });
    const result = (async () => {
      const meta = metaSchema.parse(JSON.parse(view.private_metadata));
      const values = new Map<number, number>();
      for (const eventId of meta.eventIds) {
        const text = view.state.values[`temperature_${eventId}`]?.value?.value?.trim();
        if (!text) continue;
        try {
          values.set(eventId, backfillTemperature(text));
        } catch {
          return restore('Enter temperatures from −40°F to 120°F. Check the values and try again.');
        }
      }
      if (!body.team?.id) throw Error('BACKFILL_NOT_AUTHORIZED');
      const context = await options.resolve(body.team.id, body.user.id);
      await backfill.saveTemperatures(context, meta.runId, values);
      const next = await detail(context, 'weather', values.size ? meta.page : meta.page + 1);
      if (next.submit && (values.size || view.submit?.text === 'Save and continue')) return next;
      return modal([
        sectionBlock(
          values.size
            ? 'Temperatures submitted. Saving continues in the background. Check Admin Home for progress and results.'
            : 'No temperatures entered. You can return from Admin Home anytime.',
        ),
      ]);
    })().catch(() =>
      restore(
        'The temperatures could not be queued. If this list changed, reopen it from Admin Home and try again.',
      ),
    );
    const fast = await Promise.race([result, setTimeout(1500, undefined, { ref: false })]);
    if (fast) await ack({ response_action: 'update', view: fast });
    else {
      await ack({
        response_action: 'update',
        view: modal([sectionBlock('Submitting temperatures…')]),
      });
      await client.views.update({ view_id: view.id, view: await result });
    }
  });

  return async (context: WorkspaceContext) => {
    const summary = await backfill.summary(context);
    if (!summary) return {};
    if (summary.run.clearedBy?.includes(context.actorUserId))
      return { history: actionBlock(button('Backfill results', 'yeti_backfill_history')) };
    return { blocks: [...backfillResultBlocks(summary, true), { type: 'divider' as const }] };
  };
}

export function backfillResultBlocks(
  {
    run,
    counts,
  }: NonNullable<Awaited<ReturnType<ReturnType<typeof createSeasonBackfill>['summary']>>>,
  allowClear = false,
) {
  const complete = run.phase === 'waiting' && !counts.weather && !counts.review && !counts.queued;
  const status = {
    running:
      'Importing in the background. Yeti Man will DM the admin running the import when it finishes or needs attention.',
    failed: '🔴 Import paused after an error. Check the F3 Nation App connection, then retry.',
    waiting: complete
      ? '🟢 Import complete'
      : counts.review
        ? 'Workouts need review'
        : 'Ready for missing temperatures',
  }[run.phase];
  const actions = [
    ...(counts.weather ? [button('Enter temperatures', 'yeti_backfill_weather')] : []),
    ...(counts.review ? [button('Review workouts', 'yeti_backfill_review')] : []),
    ...(run.phase === 'failed' || (run.phase === 'waiting' && counts.review)
      ? [button('Retry', 'yeti_backfill_retry')]
      : []),
    ...(complete && allowClear ? [button('Clear', 'yeti_backfill_clear', run._id)] : []),
  ];
  return [
    sectionBlock(
      `*Season backfill · ${escapeSlackText(run.label)}*\n${status}\n${counts.saved} imported · ${counts.skipped} skipped · ${counts.weather} missing temperatures · ${counts.review} to review${counts.queued ? ` · ${counts.queued} queued` : ''}`,
    ),
    ...(actions.length ? [actionBlock(...actions)] : []),
  ];
}
