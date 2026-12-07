import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { validateScoringBands } from '../../shared/scoring-bands.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { proposedPolicySchema } from '../workspace-foundation/scoring-policies.ts';
import { entrySchema } from './entry-repository.ts';
import { publishedEntries } from './published-scores.ts';
import { stagedRevisionSchema, stagedScoreSchema } from './recalculation-batches.ts';
import { seasonInputSchema } from './season-repository.ts';
export const seasonProgressSchema = z.object({
  seasonId: z.uuid(),
  generationId: z.uuid(),
  seasonVersion: z.number().int().positive(),
  mutationFence: z.number().int().nonnegative(),
  expectedCount: z.number().int().nonnegative(),
  stagedCount: z.number().int().nonnegative(),
  cursor: z.string().optional(),
  status: z.enum(['pending', 'staged', 'published']),
});
export const recalculationSchema = z
  .object({
    _id: z.uuid(),
    teamId: z.string(),
    regionId: z.uuid(),
    operationKey: z.string().min(1).max(200),
    kind: z.enum(['policy', 'unlock-catchup']).optional(),
    seasonEdit: seasonInputSchema.optional(),
    catalogCaptured: z.boolean().optional(),
    seasonId: z.uuid().optional(),
    seasonLabel: z.string().optional(),
    seasonStartDate: z.iso.date().optional(),
    seasonEndDate: z.iso.date().optional(),
    previewId: z.uuid(),
    confirmedBy: z.string(),
    reason: z.string().trim().min(1).max(500),
    publishedPolicyId: z.uuid(),
    publishedPolicyRevision: z.number().int().positive(),
    desiredPolicy: proposedPolicySchema,
    configurationRevision: z.number().int().positive(),
    seasons: z.array(seasonProgressSchema),
    status: z.enum(['staging', 'staged', 'publishing', 'completed', 'error']),
    completedAt: z.date().optional(),
    completedBy: z.string().optional(),
    version: z.number().int().positive(),
    retryCount: z.number().int().nonnegative().max(5),
    errorCode: z.string().max(100).optional(),
    createdAt: z.date(),
    updatedAt: z.date(),
  })
  .refine(
    (op) => op.desiredPolicy.teamId === op.teamId && op.desiredPolicy.regionId === op.regionId,
    'Policy tenant must match operation tenant',
  )
  .refine((op) => {
    try {
      validateScoringBands(op.desiredPolicy.bands);
      return true;
    } catch {
      return false;
    }
  }, 'Invalid desired policy');
export type Recalculation = z.infer<typeof recalculationSchema>;
export async function provisionScoreGenerationIndexes(db: Db) {
  await db
    .collection('scoringRecalculations')
    .createIndexes([{ key: { teamId: 1, regionId: 1, operationKey: 1 }, unique: true }]);
  await db
    .collection('scoreSummaryRefreshes')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, operationId: 1, seasonId: 1, phase: 1 }, unique: true },
    ]);
  await db
    .collection('ledgerReadCursors')
    .createIndexes([
      { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
      { key: { teamId: 1, regionId: 1, seasonId: 1 } },
    ]);
  await db
    .collection('scoreSummaryRefreshes')
    .createIndexes([{ key: { status: 1, createdAt: 1 } }]);
  await db
    .collection('scoringPublications')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, operationId: 1, seasonId: 1 }, unique: true },
    ]);
  await db
    .collection('entryScoreGenerations')
    .createIndexes([{ key: { teamId: 1, regionId: 1, generationId: 1, entryId: 1 } }]);
  await db
    .collection('entries')
    .createIndexes([{ key: { teamId: 1, regionId: 1, seasonId: 1, entryId: 1 } }]);
  await db
    .collection('scoringRecalculationRevisions')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, operationId: 1, entryId: 1, factVersion: 1 }, unique: true },
    ]);
  await db.collection('entryScoreGenerations').createIndexes([
    {
      key: { teamId: 1, regionId: 1, entryId: 1, factVersion: 1, generationId: 1 },
      unique: true,
    },
  ]);
}
export function createScoreGenerationRepository(db: Db) {
  const ops = db.collection<Recalculation>('scoringRecalculations');
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  return {
    async get(c: WorkspaceContext, id: string, session?: ClientSession) {
      const raw = await ops.findOne({ ...scope(c), _id: z.uuid().parse(id) }, { session });
      if (!raw) throw new Error('RECALCULATION_NOT_FOUND');
      return recalculationSchema.parse(raw);
    },
    async byKey(c: WorkspaceContext, key: string, session: ClientSession) {
      const raw = await ops.findOne({ ...scope(c), operationKey: key }, { session });
      return raw ? recalculationSchema.parse(raw) : undefined;
    },
    async insert(c: WorkspaceContext, value: Recalculation, session: ClientSession) {
      await ops.insertOne(recalculationSchema.parse({ ...value, ...scope(c) }), { session });
    },
    async replace(
      c: WorkspaceContext,
      before: Recalculation,
      after: Recalculation,
      session: ClientSession,
    ) {
      const result = await ops.replaceOne(
        { ...scope(c), _id: before._id, version: before.version },
        recalculationSchema.parse({ ...after, ...scope(c) }),
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('RECALCULATION_VERSION_CONFLICT');
    },
    async captureCatalog(c: WorkspaceContext, operationId: string, session: ClientSession) {
      const catalogs = db.collection<{
        _id: string;
        teamId: string;
        regionId: string;
        fence: number;
        pendingScoringOperationId?: string;
      }>('seasonCatalogs');
      const filter = { _id: `${c.teamId}:${c.regionId}`, ...scope(c) };
      const raw = await catalogs.findOne(filter, { session });
      const catalog = raw
        ? z.object({ pendingScoringOperationId: z.uuid().optional() }).parse(raw)
        : undefined;
      if (catalog?.pendingScoringOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
      await catalogs.updateOne(
        filter,
        { $set: { pendingScoringOperationId: operationId }, $inc: { fence: 1 } },
        { session, upsert: true },
      );
    },
    async captureSeason(
      c: WorkspaceContext,
      seasonId: string,
      version: number,
      fence: number,
      operationId: string,
      session: ClientSession,
    ) {
      const result = await db.collection('seasons').updateOne(
        {
          ...scope(c),
          seasonId,
          version,
          mutationFence: fence,
          locked: false,
          pendingScoringOperationId: { $exists: false },
        },
        { $set: { pendingScoringOperationId: operationId }, $inc: { mutationFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_SEASON_CONFLICT');
    },
    async assertSeason(
      c: WorkspaceContext,
      progress: z.infer<typeof seasonProgressSchema>,
      operationId: string,
      session: ClientSession,
    ) {
      if (
        !(await db.collection('seasons').findOne(
          {
            ...scope(c),
            seasonId: progress.seasonId,
            version: progress.seasonVersion,
            mutationFence: progress.mutationFence,
            locked: false,
            pendingScoringOperationId: operationId,
          },
          { session, projection: { _id: 1 } },
        ))
      )
        throw new Error('RECALCULATION_FACTS_CHANGED');
    },
    async batch(
      c: WorkspaceContext,
      seasonId: string,
      cursor: string | undefined,
      limit: number,
      session: ClientSession,
    ) {
      const raw = await db
        .collection('entries')
        .find(
          { ...scope(c), seasonId, ...(cursor ? { entryId: { $gt: cursor } } : {}) },
          { session },
        )
        .sort({ entryId: 1 })
        .limit(limit)
        .toArray();
      return publishedEntries(
        db,
        raw.map((value) => entrySchema.parse(value)),
        session,
      );
    },
    async stage(
      c: WorkspaceContext,
      score: z.infer<typeof stagedScoreSchema>,
      revision: z.infer<typeof stagedRevisionSchema>,
      session: ClientSession,
    ) {
      await db
        .collection('entryScoreGenerations')
        .insertOne(stagedScoreSchema.parse({ ...score, ...scope(c) }), { session });
      await db
        .collection('scoringRecalculationRevisions')
        .insertOne(stagedRevisionSchema.parse({ ...revision, ...scope(c) }), { session });
    },
  };
}
