import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import { assertWorkspaceContext } from '../workspace-foundation/context.ts';
import { proposedPolicySchema } from '../workspace-foundation/scoring-policies.ts';
import { entrySchema } from './entry-repository.ts';
import { publishedEntries } from './published-scores.ts';
import { createSeasonRepository, seasonInputSchema } from './season-repository.ts';

const metric = z.object({
  userId: z.string(),
  points: z.number().int().nonnegative().safe(),
  days: z.number().int().nonnegative(),
  rank: z.number().int().positive(),
  patch: z.boolean(),
});
const amount = z.number().int().nonnegative().safe();
const impact = z.object({
  retainedEntries: amount,
  activeEntries: amount,
  oldTotal: amount,
  newTotal: amount,
  entries: z.array(
    z.object({
      entryId: z.uuid(),
      status: z.enum(['active', 'archived']),
      oldPoints: amount,
      newPoints: amount,
    }),
  ),
  pax: z.array(z.object({ userId: z.string(), before: metric, after: metric })),
  aos: z.array(
    z.object({
      aoId: z.string(),
      oldPoints: amount,
      newPoints: amount,
      oldRank: amount,
      newRank: amount,
    }),
  ),
});
export const scoringPreviewSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  createdAt: z.date(),
  expiresAt: z.date(),
  policy: proposedPolicySchema,
  seasonEdit: seasonInputSchema.optional(),
  schedulingImpact: z.string().max(12000).optional(),
  editorDraftId: z.uuid().optional(),
  editorDraftVersion: z.number().int().positive().optional(),
  seasonId: z.uuid().optional(),
  seasonLabel: z.string().optional(),
  seasonStartDate: z.iso.date().optional(),
  seasonEndDate: z.iso.date().optional(),
  seasonCompletionThreshold: seasonInputSchema.shape.completionThreshold,
  aoLabels: z.record(z.string(), z.string()).optional(),
  configurationRevision: amount,
  factsHash: z.string().length(64),
  operationKey: z.string().min(1).max(200).optional(),
  reviewOperationKey: z.string().min(1).max(200).optional(),
  status: z.enum(['proposed', 'reviewed', 'cancelled']),
  oldBands: proposedPolicySchema.shape.bands,
  seasons: z.array(z.object({ seasonId: z.uuid(), selector: z.string(), version: amount, impact })),
  excludedLockedSeasons: z.array(
    z.object({ seasonId: z.uuid(), selector: z.string(), retainedEntries: amount }),
  ),
});
export type ScoringPreview = z.infer<typeof scoringPreviewSchema>;
export async function provisionScoringPreviewIndexes(db: Db) {
  await db.collection('scoringPreviews').createIndexes([
    { key: { teamId: 1, regionId: 1, actorUserId: 1, createdAt: -1 } },
    {
      key: { teamId: 1, regionId: 1, operationKey: 1 },
      unique: true,
      partialFilterExpression: { operationKey: { $exists: true } },
    },
  ]);
}
export function createScoringPreviewRepository(db: Db) {
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  const previews = db.collection<ScoringPreview>('scoringPreviews');
  return {
    async forOperation(c: WorkspaceContext, operationKey: string, session: ClientSession) {
      const raw = await previews.findOne(
        { ...scope(c), actorUserId: c.actorUserId, operationKey },
        { session },
      );
      return raw ? scoringPreviewSchema.parse(raw) : undefined;
    },
    async latest(c: WorkspaceContext, session: ClientSession, seasonId?: string) {
      const raw = await previews.findOne(
        {
          ...scope(c),
          actorUserId: c.actorUserId,
          status: { $ne: 'cancelled' },
          ...(seasonId ? { seasonId } : {}),
        },
        { session, sort: { createdAt: -1, _id: -1 } },
      );
      return raw ? scoringPreviewSchema.parse(raw) : undefined;
    },
    async noticeState(c: WorkspaceContext, id: string) {
      const raw = await previews.findOne(
        { ...scope(c), _id: z.uuid().parse(id), actorUserId: c.actorUserId },
        { projection: { status: 1, expiresAt: 1 } },
      );
      return raw
        ? z.object({ status: scoringPreviewSchema.shape.status, expiresAt: z.date() }).parse(raw)
        : undefined;
    },
    async markReviewedOperation(
      c: WorkspaceContext,
      id: string,
      operationKey: string,
      session: ClientSession,
    ) {
      await previews.updateOne(
        { ...scope(c), _id: id, actorUserId: c.actorUserId },
        { $set: { reviewOperationKey: operationKey } },
        { session },
      );
    },
    async facts(c: WorkspaceContext, session: ClientSession, seasonId?: string) {
      const seasons = (await createSeasonRepository(db).list(c.teamId, c.regionId, session)).filter(
        (s) => !seasonId || s.seasonId === seasonId,
      );
      const raw = await db
        .collection('entries')
        .find(
          {
            ...scope(c),
            seasonId: { $in: seasons.filter((s) => !s.locked).map((s) => s.seasonId) },
          },
          { session },
        )
        .sort({ entryId: 1 })
        .limit(10001)
        .toArray();
      if (raw.length > 10000) throw new Error('SCORING_PREVIEW_CAPACITY_EXCEEDED');
      const entries = await publishedEntries(
        db,
        raw.map((x) => entrySchema.parse(x)),
        session,
      );
      const lockedCounts: Record<string, number> = {};
      for (const season of seasons.filter((s) => s.locked))
        lockedCounts[season.seasonId] = await db
          .collection('entries')
          .countDocuments({ ...scope(c), seasonId: season.seasonId }, { session });
      return { seasons, entries, lockedCounts };
    },
    async insert(value: ScoringPreview, session: ClientSession) {
      await previews.insertOne(scoringPreviewSchema.parse(value), { session });
    },
    async get(c: WorkspaceContext, id: string, session: ClientSession) {
      const raw = await previews.findOne(
        { ...scope(c), _id: z.uuid().parse(id), actorUserId: c.actorUserId },
        { session },
      );
      if (!raw) throw new Error('SCORING_PREVIEW_NOT_FOUND');
      return scoringPreviewSchema.parse(raw);
    },
    async transition(
      c: WorkspaceContext,
      id: string,
      status: 'reviewed' | 'cancelled',
      session: ClientSession,
    ) {
      const result = await previews.updateOne(
        { ...scope(c), _id: id, actorUserId: c.actorUserId, status: 'proposed' },
        { $set: { status } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_PREVIEW_STALE');
    },
  };
}
