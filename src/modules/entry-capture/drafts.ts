import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { queuePrivateReceipt } from './private-receipts.ts';

export const editorValuesSchema = z.object({
  aoId: z.string(),
  localDate: z.string(),
  localStartTime: z.string(),
  temperatureF: z.string(),
  paxUserIds: z.array(z.string()),
  offset: z.string(),
});
export type EditorValues = z.infer<typeof editorValuesSchema>;
export const draftSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  originChannelId: z.string(),
  fixedAoId: z.uuid().optional(),
  entryId: z.uuid().optional(),
  expectedEntryVersion: z.number().int().positive().optional(),
  originalAoId: z.uuid().optional(),
  historicalPaxUserIds: z.array(z.string()).optional(),
  reviewTarget: z
    .object({
      entryVersion: z.number().int().positive(),
      configurationRevision: z.number().int().positive(),
      summary: z.string(),
    })
    .optional(),
  reviewedScoring: z
    .object({
      seasonId: z.uuid(),
      scoringPolicyId: z.uuid(),
      scoringPolicyRevision: z.number().int().positive(),
    })
    .optional(),
  configurationRevision: z.number().int().positive(),
  version: z.number().int().positive(),
  status: z.enum(['editing', 'queued', 'saved', 'cancelled']),
  values: editorValuesSchema,
  timeOrigin: z.enum(['schedule', 'user', 'required']),
  timeGeneration: z.number().int().nonnegative(),
  expiresAt: z.date(),
  createdAt: z.date(),
  submittedAt: z.date().optional(),
  viewId: z.string().optional(),
  resultDelivery: z.enum(['modal', 'private-receipt']).optional(),
  resultViewStarted: z.boolean().optional(),
  resultViewHash: z.string().optional(),
  operationKey: z.string().optional(),
  receiptEntryId: z.uuid().optional(),
  duplicate: z.boolean().optional(),
  errorCode: z.string().optional(),
  conflictLink: z
    .string()
    .regex(/^slack:\/\/channel\?/)
    .optional(),
});
export type EntryDraft = z.infer<typeof draftSchema>;
export async function provisionDraftIndexes(db: Db) {
  await db
    .collection('entryPrivateReceipts')
    .createIndexes([
      { key: { status: 1, availableAt: 1, leaseUntil: 1 } },
      { key: { status: 1, layoutVersion: 1, availableAt: 1 } },
    ]);
  await db
    .collection('entryDrafts')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, actorUserId: 1, _id: 1 } },
      { key: { teamId: 1, regionId: 1, actorUserId: 1, submittedAt: -1, _id: -1 } },
    ]);
}
export function createDraftRepository(db: Db, client: MongoClient) {
  const drafts = db.collection<EntryDraft>('entryDrafts');
  const scope = (context: WorkspaceContext, id: string) => {
    assertWorkspaceContext(context);
    z.uuid().parse(id);
    return {
      _id: id,
      teamId: context.teamId,
      regionId: context.regionId,
      actorUserId: context.actorUserId,
    };
  };
  return {
    async create(
      context: WorkspaceContext,
      input: Omit<EntryDraft, '_id' | 'teamId' | 'regionId' | 'actorUserId' | 'version' | 'status'>,
    ) {
      const draft = draftSchema.parse({
        ...input,
        ...scope(context, randomUUID()),
        version: 1,
        status: 'editing',
      });
      await drafts.insertOne(draft);
      return draft;
    },
    async latestSubmitted(context: WorkspaceContext) {
      assertWorkspaceContext(context);
      const raw = await drafts.findOne(
        {
          teamId: context.teamId,
          regionId: context.regionId,
          actorUserId: context.actorUserId,
          resultDelivery: 'private-receipt',
          operationKey: { $exists: true },
          status: { $ne: 'cancelled' },
        },
        { sort: { submittedAt: -1, _id: -1 } },
      );
      return raw ? draftSchema.parse(raw) : null;
    },
    async get(context: WorkspaceContext, id: string) {
      const raw = await drafts.findOne(scope(context, id));
      if (!raw) throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
      return draftSchema.parse(raw);
    },
    async replace(
      context: WorkspaceContext,
      before: EntryDraft,
      after: EntryDraft,
      session?: ClientSession,
      guardResultView = false,
    ) {
      const result = await drafts.replaceOne(
        {
          ...scope(context, before._id),
          version: before.version,
          status: before.status,
          ...(guardResultView
            ? {
                resultViewStarted: before.resultViewStarted ?? { $exists: false },
                resultViewHash: before.resultViewHash ?? { $exists: false },
              }
            : {}),
        },
        draftSchema.parse(after),
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('DRAFT_VERSION_CONFLICT');
    },
    async queue(
      context: WorkspaceContext,
      before: EntryDraft,
      after: EntryDraft,
      enqueue: (session: ClientSession) => Promise<unknown>,
      now = new Date(),
    ) {
      const session = client.startSession();
      try {
        let attempts = 0;
        await session.withTransaction(
          async () => {
            if (++attempts > 5) throw new Error('DRAFT_RETRY_REQUIRED');
            const result = await drafts.replaceOne(
              {
                ...scope(context, before._id),
                version: before.version,
                status: 'editing',
                expiresAt: { $gt: now },
              },
              draftSchema.parse(after),
              { session },
            );
            if (result.matchedCount !== 1) throw new Error('DRAFT_EXPIRED_OR_STALE');
            await enqueue(session);
            if (after.resultDelivery === 'private-receipt')
              await queuePrivateReceipt(db, context, after, session);
          },
          { maxCommitTimeMS: 3000 },
        );
      } finally {
        await session.endSession();
      }
    },
    async claimResultView(context: WorkspaceContext, draft: EntryDraft) {
      const result = await drafts.updateOne(
        {
          ...scope(context, draft._id),
          version: draft.version,
          status: draft.status,
          resultViewStarted: { $ne: true },
        },
        { $set: { resultViewStarted: true } },
      );
      return result.matchedCount === 1;
    },
    async recordResultViewHash(context: WorkspaceContext, draft: EntryDraft, hash: string) {
      await drafts.updateOne(
        { ...scope(context, draft._id), version: draft.version, operationKey: draft.operationKey },
        { $set: { resultViewHash: hash } },
      );
    },
    async operationActor(teamId: string, regionId: string, id: string) {
      const raw = await drafts.findOne({ _id: z.uuid().parse(id), teamId, regionId });
      if (!raw) throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
      return draftSchema.parse(raw).actorUserId;
    },
  };
}
