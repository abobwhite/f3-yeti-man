import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { actionBlock, button, sectionBlock } from '../../shared/slack-blocks.ts';
import { slackCommand } from '../../shared/slack-command.ts';
import type { createAutomaticReplyDispatcher } from '../workspace-foundation/automatic-replies.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import { assertAutomationContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import {
  allowsAutomaticChannel,
  type NationBackblastRoute,
  nationBackblastRouteSchema,
} from '../workspace-foundation/f3-nation/backblast-route.ts';
import { retryDelay } from './summary-delivery.ts';

const resultCode = z.enum([
  'SOURCE_REVIEW',
  'WEATHER_REVIEW',
  'manual-review',
  'reference-review',
  'no-local-attendees',
  'saved',
  'unchanged',
  'archived',
]);
export function renderSourceResult(
  raw: string,
  link?: string,
  source?: { channelId: string; messageTs: string; version: number },
  temperatureActionLabel = 'Add temperature',
) {
  const code = resultCode.parse(raw);
  const text =
    {
      SOURCE_REVIEW: `Yeti could not safely verify this official workout, its timezone or local attendance. No new facts were accepted. Review the F3 Nation App Backblast; Yeti will retry automatically, or use ${slackCommand()} log for an unlinked manual entry.`,
      WEATHER_REVIEW: source
        ? 'Yeti needs usable actual-air weather in the F3 Nation App Backblast. Add or correct the temperature here. Yeti preserves sibling metadata and saves to F3 Nation App before accepting competition credit; changes require your explicit Save.'
        : 'Yeti needs usable actual-air weather in the F3 Nation App Backblast. Review the existing F3 Nation App weather record; it is preserved, and no new competition credit is accepted until the temperature can be verified.',
      'manual-review':
        'An existing manual entry was preserved. F3 Nation App facts need explicit attachment before replacing it.',
      'reference-review':
        'The official workout date, time or AO changed. Existing entry facts were preserved; explicit review is required.',
      'no-local-attendees':
        'No verified local workspace attendees are available for this Backblast. No new competition credit was created.',
      saved: 'This Backblast is linked to the existing Yeti entry.',
      unchanged: 'This Backblast is linked to the existing Yeti entry.',
      archived: 'Archived Yeti entry — no competition credit and no automatic restoration.',
    }[code] + (link ? ` <${link}|View entry>` : '');
  return {
    text,
    blocks: [
      sectionBlock(text),
      ...(code === 'WEATHER_REVIEW' && source
        ? [
            actionBlock(
              button(
                temperatureActionLabel,
                'yeti_nation_temperature',
                JSON.stringify({ kind: 'source', ...source }),
              ),
            ),
          ]
        : []),
    ],
  };
}
const resultSchema = z.object({
  _id: z.string(),
  teamId: z.string(),
  regionId: z.uuid(),
  channelId: z.string(),
  messageTs: z.string(),
  sourceVersion: z.number().int().positive(),
  backblastRoute: nationBackblastRouteSchema.optional(),
  weatherMissing: z.boolean().optional(),
  addTemperatureAction: z.boolean().optional(),
  code: resultCode,
  entryId: z.uuid().optional(),
  revision: z.number().int().positive(),
  status: z.enum(['pending', 'leased', 'sending', 'succeeded', 'suppressed', 'uncertain']),
  availableAt: z.date(),
  leaseId: z.uuid().optional(),
  leaseUntil: z.date().optional(),
  sentTs: z.string().optional(),
});
type Result = z.infer<typeof resultSchema>;
export async function provisionSourceResultIndexes(db: Db) {
  await db
    .collection('captureSourceResults')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, channelId: 1, messageTs: 1 }, unique: true },
      { key: { status: 1, availableAt: 1, leaseUntil: 1 } },
    ]);
}
export function createSourceResults(options: {
  nationEditing?: boolean;
  db: Db;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'readIngestionConfiguration'>;
  automaticReplies: ReturnType<typeof createAutomaticReplyDispatcher>;
  resolve(teamId: string): Promise<WorkspaceContext>;
  fenceSource(
    context: WorkspaceContext,
    source: { channelId: string; messageTs: string; version: number },
    session: ClientSession,
  ): Promise<void>;
  authorize(context: WorkspaceContext, channelId: string): Promise<void>;
  entry(
    context: WorkspaceContext,
    entryId: string,
  ): Promise<{
    primary?: { channelId: string; messageTs: string };
    link?: string;
    suppressAutomaticSummary?: boolean;
  }>;
  reserveSlot(context: WorkspaceContext, now: Date): Promise<number>;
  deferSlot(context: WorkspaceContext, until: Date): Promise<void>;
  slack(context: WorkspaceContext): Promise<{
    post(
      channelId: string,
      threadTs: string,
      message: ReturnType<typeof renderSourceResult>,
    ): Promise<string>;
    update(
      channelId: string,
      ts: string,
      message: ReturnType<typeof renderSourceResult>,
    ): Promise<void>;
  }>;
  now?: () => Date;
}) {
  const rows = options.db.collection<Result>('captureSourceResults'),
    now = options.now ?? (() => new Date());
  const scoped = (c: WorkspaceContext) => {
    assertAutomationContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  return {
    async queue(
      context: WorkspaceContext,
      source: {
        channelId: string;
        messageTs: string;
        version: number;
        backblastRoute?: NationBackblastRoute;
        weatherMissing?: boolean;
      },
      rawCode: string,
      entryId?: string,
    ) {
      const code = resultCode.parse(rawCode),
        tenant = scoped(context),
        key = { ...tenant, channelId: source.channelId, messageTs: source.messageTs };
      const prior = await rows.findOne(key);
      const addTemperatureAction =
        options.nationEditing === true &&
        source.weatherMissing !== undefined &&
        code === 'WEATHER_REVIEW';
      if (entryId) {
        const state = await options.entry(context, entryId);
        if (state.suppressAutomaticSummary) return;
        if (
          ['saved', 'unchanged'].includes(code) &&
          !prior &&
          state.primary?.channelId === source.channelId &&
          state.primary.messageTs === source.messageTs
        )
          return;
      }
      if (
        prior &&
        (prior.sourceVersion > source.version ||
          (prior.sourceVersion === source.version &&
            prior.code === code &&
            prior.entryId === entryId &&
            prior.weatherMissing === source.weatherMissing &&
            prior.addTemperatureAction === addTemperatureAction))
      )
        return;
      const _id = prior?._id ?? createHash('sha256').update(JSON.stringify(key)).digest('hex');
      const next = resultSchema.parse({
        ...prior,
        ...key,
        _id,
        sourceVersion: source.version,
        addTemperatureAction,
        ...(source.weatherMissing !== undefined ? { weatherMissing: source.weatherMissing } : {}),
        ...(source.backblastRoute ? { backblastRoute: source.backblastRoute } : {}),
        code,
        ...(entryId ? { entryId } : {}),
        revision: (prior?.revision ?? 0) + 1,
        status: prior && ['sending', 'uncertain'].includes(prior.status) ? 'uncertain' : 'pending',
        availableAt: now(),
      });
      if (prior) await rows.replaceOne({ _id, revision: prior.revision }, next);
      else {
        try {
          await rows.insertOne(next);
        } catch (error) {
          if (
            typeof error !== 'object' ||
            error === null ||
            !('code' in error) ||
            error.code !== 11000
          )
            throw error;
        }
      }
    },
    async runOnce() {
      // A lost response or process death after initiation is never automatically re-posted.
      await rows.updateMany(
        { status: 'sending', leaseUntil: { $lte: now() } },
        { $set: { status: 'uncertain' } },
      );
      const raw = await rows.findOneAndUpdate(
        {
          status: { $in: ['pending', 'leased'] },
          availableAt: { $lte: now() },
          $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now() } }],
        },
        {
          $set: {
            status: 'leased',
            leaseId: randomUUID(),
            leaseUntil: new Date(now().getTime() + 30000),
          },
        },
        { returnDocument: 'after', sort: { availableAt: 1 } },
      );
      if (!raw) return;
      const row = resultSchema.parse(raw);
      const owned = {
        _id: row._id,
        teamId: row.teamId,
        regionId: row.regionId,
        revision: row.revision,
        leaseId: row.leaseId,
      };
      let context: WorkspaceContext;
      try {
        context = await options.resolve(row.teamId);
        assertAutomationContext(context);
      } catch (error) {
        if (error instanceof Error && error.message === 'AUTOMATIC_INSTALLATION_UNAVAILABLE') {
          await rows.updateOne(owned, {
            $set: { status: 'suppressed' },
            $unset: { leaseId: '', leaseUntil: '' },
          });
          return;
        }
        throw error;
      }
      let started = false;
      try {
        if (context.regionId !== row.regionId) throw new Error('SOURCE_CHANGED');
        const config = await options.configuration.readIngestionConfiguration(context);
        if (!allowsAutomaticChannel(config, row.channelId, row.backblastRoute))
          throw new Error('SOURCE_CHANGED');
        await options.authorize(context, row.channelId);
        const state = row.entryId ? await options.entry(context, row.entryId) : {};
        if (state.suppressAutomaticSummary) {
          await rows.updateOne(owned, {
            $set: { status: 'suppressed' },
            $unset: { leaseId: '', leaseUntil: '' },
          });
          return;
        }
        if (row.entryId && !state.link) {
          await rows.updateOne(owned, {
            $set: { status: 'pending', availableAt: new Date(now().getTime() + 15000) },
            $unset: { leaseId: '', leaseUntil: '' },
          });
          return;
        }
        const wait = await options.reserveSlot(context, now());
        if (wait > 0) {
          await rows.updateOne(owned, {
            $set: { status: 'pending', availableAt: new Date(now().getTime() + wait) },
            $unset: { leaseId: '', leaseUntil: '' },
          });
          return;
        }
        const message = renderSourceResult(
          row.code,
          state.link,
          row.addTemperatureAction && options.nationEditing
            ? { channelId: row.channelId, messageTs: row.messageTs, version: row.sourceVersion }
            : undefined,
          row.weatherMissing ? 'Add temperature' : 'Set temperature',
        );
        const slack = await options.slack(context);
        const marked = await rows.updateOne(
          { ...owned, status: 'leased' },
          { $set: { status: 'sending' } },
        );
        if (marked.matchedCount !== 1) return;
        const result = await options.automaticReplies.dispatch(
          context,
          config.revision,
          () => {
            started = true;
            const sentTs = row.sentTs;
            return sentTs
              ? slack.update(row.channelId, sentTs, message).then(() => sentTs)
              : slack.post(row.channelId, row.messageTs, message);
          },
          (session) =>
            options.fenceSource(
              context,
              { channelId: row.channelId, messageTs: row.messageTs, version: row.sourceVersion },
              session,
            ),
        );
        if (result.status === 'suppressed') {
          await rows.updateOne(owned, { $set: { status: 'suppressed' } });
          return;
        }
        const recorded = await rows.updateOne(owned, {
          $set: { status: 'succeeded', sentTs: result.response },
          $unset: { leaseId: '', leaseUntil: '' },
        });
        if (recorded.matchedCount === 0) {
          // A newer desired revision may have quarantined this still-running send.
          // Its confirmed reference is safe to retain; update that same message next.
          await rows.updateOne(
            {
              _id: row._id,
              teamId: row.teamId,
              regionId: row.regionId,
              leaseId: row.leaseId,
              status: 'uncertain',
            },
            {
              $set: { status: 'pending', sentTs: result.response, availableAt: now() },
              $unset: { leaseId: '', leaseUntil: '' },
            },
          );
        }
      } catch (error) {
        const delay = retryDelay(error);
        if (delay !== null) await options.deferSlot(context, new Date(now().getTime() + delay));
        const suppressed =
          error instanceof Error &&
          ['AUTOMATIC_CAPTURE_DISABLED', 'SOURCE_CHANGED'].includes(error.message);
        await rows.updateOne(owned, {
          $set: {
            status:
              delay !== null
                ? 'pending'
                : started
                  ? 'uncertain'
                  : suppressed
                    ? 'suppressed'
                    : 'pending',
            availableAt: new Date(now().getTime() + (delay === null ? 30000 : delay + 1100)),
          },
          $unset: { leaseId: '', leaseUntil: '' },
        });
      }
    },
  };
}
