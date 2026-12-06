import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { type Entry, entrySchema, outboxSchema } from './entry-repository.ts';

const keySchema = z.object({
  operationId: z.uuid(),
  seasonId: z.uuid(),
  phase: z.enum(['published', 'completed', 'season-state']),
});
export const refreshSchema = keySchema
  .extend({
    teamId: z.string(),
    regionId: z.uuid(),
    generationId: z.string().min(1).optional(),
    actorUserId: z.string(),
    status: z.enum(['pending', 'completed']),
    cursor: z.string().optional(),
    createdAt: z.date(),
  })
  .refine(
    (refresh) => refresh.phase === 'season-state' || refresh.generationId !== undefined,
    'Scoring publication refresh requires a generation',
  );
export function buildRefreshJobs(entries: Entry[], refresh: z.infer<typeof refreshSchema>) {
  return entries.map((entry) => {
    if (
      entry.teamId !== refresh.teamId ||
      entry.regionId !== refresh.regionId ||
      entry.seasonId !== refresh.seasonId
    )
      throw new Error('SUMMARY_REFRESH_TENANT_MISMATCH');
    return outboxSchema.parse({
      teamId: refresh.teamId,
      regionId: refresh.regionId,
      operationKey: `${refresh.phase === 'season-state' ? 'season' : 'scoring'}:${refresh.operationId}:${refresh.phase}:${entry.entryId}`,
      entryId: entry.entryId,
      desiredRevision: entry.version,
      ...(refresh.generationId === undefined ? {} : { desiredGenerationId: refresh.generationId }),
      // Delivery reloads the authoritative destination and latest generation; these versions are hints.
      kind: 'entry-summary',
      status: 'pending',
      createdAt: refresh.createdAt,
    });
  });
}
/** Insert in the season transaction so a committed lock/unlock cannot lose its refresh. */
export async function queueSeasonSummaryRefresh(
  db: Db,
  context: WorkspaceContext,
  seasonId: string,
  session: ClientSession,
  createdAt: Date,
) {
  assertWorkspaceContext(context);
  await db.collection('scoreSummaryRefreshes').insertOne(
    refreshSchema.parse({
      teamId: context.teamId,
      regionId: context.regionId,
      seasonId,
      operationId: randomUUID(),
      phase: 'season-state',
      actorUserId: context.actorUserId,
      status: 'pending',
      createdAt,
    }),
    { session },
  );
}
/** Publication/lifecycle transactions enqueue manifests; summary workers expand bounded batches. */
export function createGenerationRefreshes(
  db: Db,
  client: MongoClient,
  fenceActive: (c: WorkspaceContext, session: ClientSession) => Promise<void>,
) {
  const refreshes = db.collection('scoreSummaryRefreshes');
  return {
    async next() {
      const raw = await refreshes.findOne({ status: 'pending' }, { sort: { createdAt: 1 } });
      if (!raw) return null;
      const value = refreshSchema.parse(raw);
      return {
        teamId: value.teamId,
        regionId: value.regionId,
        actorUserId: value.actorUserId,
        operationId: value.operationId,
        seasonId: value.seasonId,
        phase: value.phase,
      };
    },
    async queue(c: WorkspaceContext, input: z.infer<typeof keySchema>, size = 100) {
      assertWorkspaceContext(c);
      const key = keySchema.parse(input);
      z.number().int().min(1).max(500).parse(size);
      const tenant = { teamId: c.teamId, regionId: c.regionId };
      const session = client.startSession();
      let attempts = 0;
      try {
        return await session.withTransaction(
          async () => {
            if (++attempts > 3) throw new Error('SUMMARY_REFRESH_RETRY_EXHAUSTED');
            await fenceActive(c, session);
            const raw = await refreshes.findOne({ ...tenant, ...key }, { session });
            if (!raw) throw new Error('SUMMARY_REFRESH_NOT_FOUND');
            const refresh = refreshSchema.parse(raw);
            if (refresh.status === 'completed') return 0;
            const entries = await db
              .collection('entries')
              .find(
                {
                  ...tenant,
                  seasonId: refresh.seasonId,
                  ...(refresh.cursor ? { entryId: { $gt: refresh.cursor } } : {}),
                },
                { session },
              )
              .sort({ entryId: 1 })
              .limit(size + 1)
              .toArray();
            const jobs = buildRefreshJobs(
              entries.slice(0, size).map((value) => entrySchema.parse(value)),
              refresh,
            );
            if (jobs.length) await db.collection('messageOutbox').insertMany(jobs, { session });
            const last = jobs.at(-1);
            await refreshes.updateOne(
              { ...tenant, ...key },
              {
                $set: {
                  ...(last ? { cursor: last.entryId } : {}),
                  status: entries.length <= size ? 'completed' : 'pending',
                },
              },
              { session },
            );
            return jobs.length;
          },
          { maxCommitTimeMS: 5000 },
        );
      } finally {
        await session.endSession();
      }
    },
  };
}
