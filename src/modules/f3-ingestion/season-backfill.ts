import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { jsonFingerprint } from '../../shared/json-fingerprint.ts';
import { regionLocalDate } from '../../shared/season-selector.ts';
import { scoringTemperature } from '../../shared/temperature-snapshot.ts';
import type { NationEditRequest } from '../entry-capture/nation-edit-repository.ts';
import {
  canFillMissingNationTemperature,
  nationEditFailureCode,
  parseNationTemperature,
} from '../entry-capture/nation-edit-rules.ts';
import type { createNationEdits } from '../entry-capture/nation-edits.ts';
import type { NationTarget } from '../entry-capture/nation-target.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import {
  assertWorkspaceContext,
  type createWorkspaceContextProvider,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { f3Id, f3Pages, f3Time } from '../workspace-foundation/f3-nation/directory.ts';

export type BackfillSelection = {
  id: string;
  label: string;
  startDate: string;
  endDate: string;
  timezone: string;
  cutoff: Date;
};

type Run = BackfillSelection & {
  _id: string;
  teamId: string;
  regionId: string;
  actorUserId: string;
  cursor: string;
  phase: 'running' | 'waiting' | 'failed';
  clearedBy?: string[];
  lease?: string;
  leaseUntil?: Date;
  availableAt: Date;
};
export type BackfillCounts = Record<ItemStatus, number>;
type ItemStatus = 'queued' | 'weather' | 'review' | 'saved' | 'skipped';
type Direct = Extract<NationTarget, { kind: 'direct' }>;
export type BackfillItem = {
  _id: string;
  runId: string;
  target: Direct;
  aoName: string;
  startTime: string;
  actorUserId: string;
  status: ItemStatus;
  availableAt: Date;
  temperatureF?: number;
  request?: NationEditRequest;
  recover?: boolean;
  reason?: string;
};

const candidateSchema = z.object({
  id: f3Id,
  orgId: f3Id,
  startDate: z.iso.date(),
  startTime: z.string().nullish(),
  isPrivate: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
const batchSize = 60;
const ignored = new Set([
  'NATION_ENTRY_ALREADY_EXISTS',
  'NATION_ALREADY_LINKED',
  'ENTRY_ARCHIVED',
  'BACKFILL_OUTSIDE_WINDOW',
  'NATION_BACKBLAST_NOT_POSTED',
]);
function nextDate(date: string) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + 1);
  return value.toISOString().slice(0, 10);
}
export function backfillTemperature(value: string): number {
  return parseNationTemperature(value);
}
export function backfillOutcomeText(
  phase: 'waiting' | 'failed',
  label: string,
  counts: BackfillCounts,
) {
  const subject = `Season backfill for ${label.slice(0, 75)}`;
  if (phase === 'failed')
    return `${subject} paused after an error. Open Yeti Man Home to retry. ${counts.saved} workouts imported so far.`;
  const next = [];
  if (counts.weather) next.push(`enter temperatures for ${counts.weather} workouts`);
  if (counts.review) next.push(`review ${counts.review} workouts`);
  const total = `${counts.saved} imported · ${counts.skipped} skipped`;
  return next.length
    ? `${subject} needs your input. Open Yeti Man Home to ${next.join(' and ')}. ${total}.`
    : `${subject} is complete. ${total}. See Yeti Man Home for results.`;
}
export async function provisionSeasonBackfillIndexes(db: Db) {
  await db
    .collection('seasonBackfillRuns')
    .createIndexes([
      { key: { teamId: 1 }, unique: true },
      { key: { phase: 1, availableAt: 1, leaseUntil: 1 } },
    ]);
  await db
    .collection('seasonBackfillItems')
    .createIndexes([
      { key: { runId: 1, status: 1, availableAt: 1 } },
      { key: { runId: 1, status: 1, 'target.localDate': 1, aoName: 1, startTime: 1 } },
    ]);
}

export function createSeasonBackfill(options: {
  db: Db;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'assertConfigured'>;
  api(context: WorkspaceContext): Promise<F3NationClient>;
  edits: Pick<
    ReturnType<typeof createNationEdits>,
    'inspect' | 'preview' | 'submit' | 'observeResult' | 'result'
  >;
  resolve(teamId: string, actorUserId: string): Promise<WorkspaceContext>;
  requireAdmin(context: WorkspaceContext, session?: ClientSession): Promise<unknown>;
  withAdminCommit: ReturnType<typeof createWorkspaceContextProvider>['withAdminCommit'];
  queueOutcome?(
    context: WorkspaceContext,
    transitionId: string,
    text: string,
    session: ClientSession,
  ): Promise<unknown>;
  notify(context: WorkspaceContext): Promise<void>;
  now?: () => Date;
}) {
  const { db, edits } = options;
  const runs = db.collection<Run>('seasonBackfillRuns');
  const items = db.collection<BackfillItem>('seasonBackfillItems');
  const now = options.now ?? (() => new Date());
  const after = (ms: number) => new Date(now().getTime() + ms);
  const itemId = (runId: string, eventId: number) => `${runId}:${eventId}`;
  function scope(context: WorkspaceContext) {
    assertWorkspaceContext(context);
    return { teamId: context.teamId, regionId: context.regionId };
  }

  async function countItems(runId: string, session?: ClientSession): Promise<BackfillCounts> {
    const counts = { queued: 0, weather: 0, review: 0, saved: 0, skipped: 0 };
    for await (const row of items.aggregate<{ _id: ItemStatus; count: number }>(
      [{ $match: { runId } }, { $group: { _id: '$status', count: { $sum: 1 } } }],
      { session },
    ))
      counts[row._id] = row.count;
    return counts;
  }

  async function scan(context: WorkspaceContext, run: Run) {
    const config = await options.configuration.assertConfigured(context);
    if (config.timezone !== run.timezone || !config.f3NationRegionId)
      throw Error('BACKFILL_CONFIGURATION_CHANGED');
    const linkedRegion = config.f3NationRegionId;
    const api = await options.api(context);
    const rows = await f3Pages(
      (page) =>
        api.get(
          '/v1/event-instance',
          {
            regionOrgId: String(linkedRegion),
            startDate: run.cursor,
            startDateTo: run.cursor,
            pageIndex: String(page),
            pageSize: '100',
          },
          true,
        ),
      candidateSchema,
      'eventInstances',
      'totalCount',
    );
    if (rows.some((row) => row.startDate !== run.cursor)) throw Error('BACKFILL_INVALID_DATE');
    if (new Set(rows.map((row) => row.id)).size !== rows.length)
      throw Error('BACKFILL_AMBIGUOUS_WORKOUTS');
    const candidates = rows.flatMap((row): BackfillItem[] => {
      const ao = config.aos.find((ao) => ao.active && ao.f3NationAoId === row.orgId);
      const time = row.startTime ? f3Time(row.startTime) : undefined;
      if (!ao || !time || row.isPrivate || row.isActive === false) return [];
      return [
        {
          _id: itemId(run._id, row.id),
          runId: run._id,
          actorUserId: run.actorUserId,
          aoName: ao.name,
          startTime: time,
          status: 'queued',
          availableAt: now(),
          target: {
            kind: 'direct',
            regionId: linkedRegion,
            aoId: row.orgId,
            localDate: row.startDate,
            eventInstanceId: row.id,
            channelId: ao.channelId,
            backfill: { runId: run._id, seasonId: run.id, cutoff: run.cutoff.toISOString() },
          },
        },
      ];
    });
    if (candidates.length)
      await items.bulkWrite(
        candidates.map((item) => ({
          updateOne: { filter: { _id: item._id }, update: { $setOnInsert: item }, upsert: true },
        })),
        { ordered: false },
      );
  }

  async function process(item: BackfillItem, run: Run) {
    const filter = { _id: item._id, status: 'queued' as const, availableAt: item.availableAt };
    try {
      const context = await options.resolve(run.teamId, item.actorUserId);
      if (context.regionId !== run.regionId) throw Error('BACKFILL_NOT_AUTHORIZED');
      await options.requireAdmin(context);
      if (!item.request) {
        const workout = await edits.inspect(context, item.target);
        if (workout.weather.status !== 'available') {
          if (!canFillMissingNationTemperature(workout.weather))
            throw Error('BACKFILL_WEATHER_UNUSABLE');
          if (item.temperatureF === undefined) {
            await items.updateOne(filter, { $set: { status: 'weather' } });
            return;
          }
        }
        const { request } = await edits.preview(context, item.target, item.temperatureF);
        await items.updateOne(
          { ...filter, request: { $exists: false } },
          { $set: { request, availableAt: now() } },
        );
        return;
      }
      const result = await edits
        .observeResult(context, item.request.operationId)
        .catch((error: unknown) => {
          if (!(error instanceof Error) || error.message !== 'NOT_FOUND_OR_FORBIDDEN') throw error;
          return undefined;
        });
      if (item.recover && result && (result.status === 'review' || result.status === 'uncertain'))
        await edits.result(context, item.request.operationId, true);
      if (!result) await edits.submit(context, item.request);
      if (
        !result ||
        item.recover ||
        result.status === 'pending' ||
        result.status === 'processing'
      ) {
        await items.updateOne(filter, {
          $set: { availableAt: after(3000) },
          $unset: { recover: '' },
        });
        return;
      }
      if (result.status === 'succeeded') {
        await items.updateOne(filter, { $set: { status: 'saved' } });
        return;
      }
      const reason = result.resultCode ?? 'BACKFILL_SAVE_FAILED';
      const status = ignored.has(reason) && !result.remoteStarted ? 'skipped' : 'review';
      await items.updateOne(filter, {
        $set: { status, reason },
        ...(!result.remoteStarted ? { $unset: { request: '' } } : {}),
      });
    } catch (error) {
      const reason = nationEditFailureCode(error);
      await items.updateOne(filter, {
        $set: { status: ignored.has(reason) && !item.request ? 'skipped' : 'review', reason },
      });
    }
  }

  return {
    async start(context: WorkspaceContext, selection: BackfillSelection, session: ClientSession) {
      const cutoffDate = regionLocalDate(selection.cutoff, selection.timezone);
      const endDate =
        selection.endDate.localeCompare(cutoffDate) > 0 ? cutoffDate : selection.endDate;
      if (endDate < selection.startDate) throw Error('BACKFILL_INVALID_SEASON');
      await runs.insertOne(
        {
          ...selection,
          ...scope(context),
          _id: randomUUID(),
          actorUserId: context.actorUserId,
          endDate,
          cursor: selection.startDate,
          phase: 'running',
          availableAt: now(),
        },
        { session },
      );
    },
    async authorize(context: WorkspaceContext, target: Direct, session?: ClientSession) {
      await options.requireAdmin(context, session);
      const runId = target.backfill?.runId;
      const run = runId && (await runs.findOne({ _id: runId, ...scope(context) }, { session }));
      const item =
        run &&
        (await items.findOne(
          {
            _id: itemId(run._id, target.eventInstanceId),
            runId,
            status: 'queued',
            actorUserId: context.actorUserId,
          },
          { session },
        ));
      if (!item || jsonFingerprint(item.target) !== jsonFingerprint(target))
        throw Error('BACKFILL_NOT_AUTHORIZED');
    },
    async summary(context: WorkspaceContext) {
      await options.requireAdmin(context);
      const run = await runs.findOne(scope(context));
      if (!run) return;
      return { run, counts: await countItems(run._id) };
    },
    async clear(context: WorkspaceContext, runId: string) {
      await options.withAdminCommit(context, async (session) => {
        const run = await runs.findOne(
          { _id: runId, ...scope(context), phase: 'waiting' },
          { session },
        );
        if (!run) return;
        const counts = await countItems(runId, session);
        if (!counts.weather && !counts.review && !counts.queued)
          await runs.updateOne(
            { _id: runId },
            { $addToSet: { clearedBy: context.actorUserId } },
            { session },
          );
      });
      await options.notify(context);
    },
    async page(context: WorkspaceContext, status: 'weather' | 'review', page: number) {
      await options.requireAdmin(context);
      const run = await runs.findOne(scope(context));
      if (!run) throw Error('BACKFILL_NOT_AUTHORIZED');
      const filter = { runId: run._id, status };
      const total = await items.countDocuments(filter);
      const index = Math.max(0, Math.min(page, Math.ceil(total / batchSize) - 1));
      const rows = await items
        .find(filter)
        .sort({
          'target.localDate': 1,
          aoName: 1,
          startTime: 1,
          _id: 1,
        })
        .skip(index * batchSize)
        .limit(batchSize)
        .toArray();
      return { run, rows, index, more: total > (index + 1) * batchSize };
    },
    async saveTemperatures(context: WorkspaceContext, runId: string, values: Map<number, number>) {
      await options.withAdminCommit(context, async (session) => {
        await options.requireAdmin(context, session);
        const run = await runs.findOne({ _id: runId, ...scope(context) }, { session });
        if (!run) throw Error('BACKFILL_NOT_AUTHORIZED');
        for (const [eventId, temperatureF] of values) {
          scoringTemperature(temperatureF);
          const result = await items.updateOne(
            { _id: itemId(runId, eventId), runId, status: 'weather' },
            {
              $set: {
                status: 'queued',
                temperatureF,
                actorUserId: context.actorUserId,
                availableAt: now(),
              },
            },
            { session },
          );
          if (!result.matchedCount) throw Error('BACKFILL_STALE_FORM');
        }
        if (values.size && run.phase !== 'failed')
          await runs.updateOne(
            { _id: runId },
            { $set: { phase: 'running', availableAt: now() } },
            { session },
          );
      });
      if (values.size) await options.notify(context).catch(() => {});
    },
    async retry(context: WorkspaceContext) {
      await options.withAdminCommit(context, async (session) => {
        await options.requireAdmin(context, session);
        const run = await runs.findOne(
          { ...scope(context), phase: { $ne: 'running' } },
          { session },
        );
        if (!run || run.lease) return;
        if (
          run.phase === 'waiting' &&
          !(await items.findOne({ runId: run._id, status: 'review' }, { session }))
        )
          return;
        await items.updateMany(
          { runId: run._id, status: { $in: ['review', 'queued'] }, request: { $exists: false } },
          { $set: { status: 'queued', actorUserId: context.actorUserId, availableAt: now() } },
          { session },
        );
        await items.updateMany(
          { runId: run._id, status: 'review', request: { $exists: true } },
          { $set: { status: 'queued', recover: true, availableAt: now() } },
          { session },
        );
        await runs.updateOne(
          { _id: run._id },
          { $set: { phase: 'running', actorUserId: context.actorUserId, availableAt: now() } },
          { session },
        );
      });
      await options.notify(context);
    },
    async runOnce() {
      const lease = randomUUID();
      const run = await runs.findOneAndUpdate(
        {
          phase: 'running',
          availableAt: { $lte: now() },
          $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: now() } }],
        },
        { $set: { lease, leaseUntil: after(120000) } },
        { returnDocument: 'after', sort: { availableAt: 1 } },
      );
      if (!run) return;
      const owned = { _id: run._id, lease };
      const heartbeat = setInterval(() => {
        void runs.updateOne(owned, { $set: { leaseUntil: after(120000) } }).catch(() => {});
      }, 25000);
      let context: WorkspaceContext | undefined;
      let phase: Run['phase'] = 'running';
      let availableAt = now();
      try {
        context = await options.resolve(run.teamId, run.actorUserId);
        if (context.regionId !== run.regionId) throw Error('BACKFILL_NOT_AUTHORIZED');
        await options.requireAdmin(context);
        const item = await items.findOne(
          { runId: run._id, status: 'queued', availableAt: { $lte: now() } },
          {
            sort: { availableAt: 1 },
          },
        );
        if (item) {
          await process(item, run);
        } else if (run.cursor <= run.endDate) {
          await scan(context, run);
          await runs.updateOne(owned, { $set: { cursor: nextDate(run.cursor) } });
        } else {
          const queued = await items.findOne(
            { runId: run._id, status: 'queued' },
            { sort: { availableAt: 1 } },
          );
          if (queued) availableAt = queued.availableAt;
          else phase = 'waiting';
        }
      } catch {
        phase = 'failed';
      } finally {
        clearInterval(heartbeat);
        // Keep the outcome and its private notification together across worker restarts.
        phase = await db.client.withSession((session) =>
          session.withTransaction(async () => {
            const counts = phase === 'running' ? undefined : await countItems(run._id, session);
            const nextPhase = phase === 'waiting' && counts?.queued ? 'running' : phase;
            const released = await runs.updateOne(
              owned,
              { $set: { phase: nextPhase, availableAt }, $unset: { lease: '', leaseUntil: '' } },
              { session },
            );
            if (!released.matchedCount) return 'running';
            if (context?.regionId === run.regionId && counts && nextPhase !== 'running')
              await options.queueOutcome?.(
                context,
                lease,
                backfillOutcomeText(nextPhase, run.label, counts),
                session,
              );
            return nextPhase;
          }),
        );
      }
      if (context?.regionId === run.regionId && phase !== 'running') await options.notify(context);
    },
  };
}
