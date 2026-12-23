import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { temperatureSnapshotSchema } from '../../shared/temperature-snapshot.ts';
import {
  assertWorkspaceContext,
  isAutomationContext,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { sourceSchema } from './entry-source.ts';
import { nationReferenceSchema } from './nation-reference.ts';
import { publishedEntry } from './published-scores.ts';
import { temperatureSchema, workoutReferenceSchema } from './types.ts';

const id = z.string().regex(/^[A-Z][A-Z0-9]+$/);

export { sourceSchema } from './entry-source.ts';
export const entrySchema = z
  .object({
    _id: z.uuid(),
    schemaVersion: z.literal(1),
    teamId: id,
    regionId: z.uuid(),
    entryId: z.uuid(),
    seasonId: z.uuid(),
    workoutReference: workoutReferenceSchema,
    temperatureF: temperatureSchema,
    temperatureSnapshot: temperatureSnapshotSchema.optional(),
    paxUserIds: z.array(id),
    nationReference: nationReferenceSchema.optional(),
    sourceQUserIds: z.array(id),
    pointsPerPax: z.number().int().nonnegative().safe(),
    scoringPolicyId: z.uuid(),
    scoringPolicyRevision: z.number().int().positive(),
    generationId: z.string().min(1),
    status: z.enum(['active', 'archived']),
    archivedBy: id.optional(),
    archivedAt: z.date().optional(),
    archiveReason: z.string().min(1).max(500).optional(),
    version: z.number().int().positive(),
    createdBy: id,
    createdAt: z.date(),
    updatedBy: id,
    updatedAt: z.date(),
  })
  .refine((entry) => entry.paxUserIds.length > 0 || !!entry.nationReference, {
    message: 'Only F3 Nation App-backed entries may have no remaining local attendees.',
  })
  .refine(
    (entry) =>
      !entry.nationReference ||
      (entry.temperatureSnapshot?.origin === 'f3-nation' &&
        entry.nationReference.eventInstanceId === entry.temperatureSnapshot.eventInstanceId &&
        entry.nationReference.regionId === entry.temperatureSnapshot.regionId &&
        entry.nationReference.aoId === entry.temperatureSnapshot.aoId),
    { message: 'F3 Nation App reference and snapshot must agree.' },
  )
  .refine(
    (entry) =>
      !entry.nationReference?.backblastRoute ||
      (entry.nationReference.backblastRoute.regionId === entry.nationReference.regionId &&
        entry.nationReference.backblastRoute.aoId === entry.nationReference.aoId &&
        entry.nationReference.backblastRoute.channelId === entry.nationReference.source.channelId),
    { message: 'F3 Nation App Backblast route must match the accepted source and official AO.' },
  )
  .refine(
    (entry) =>
      !entry.temperatureSnapshot ||
      entry.temperatureF === entry.temperatureSnapshot.scoringTemperatureF,
    { message: 'Entry scoring temperature must match its accepted snapshot.' },
  );
export type Entry = z.infer<typeof entrySchema>;
export const receiptSchema = z.object({
  teamId: id,
  regionId: z.uuid(),
  operationKey: z.string().min(1),
  actorUserId: id,
  payloadHash: z.string().length(64),
  entryId: z.uuid(),
  version: z.number().int().positive(),
  outcome: z.enum(['saved', 'duplicate']),
  committedAt: z.date(),
});
export type SaveReceipt = z.infer<typeof receiptSchema>;
const revisionSchema = z.object({
  teamId: id,
  regionId: z.uuid(),
  entryId: z.uuid(),
  version: z.number().int().positive(),
  actorUserId: id,
  operationKey: z.string().min(1),
  action: z.enum(['create', 'modify', 'archive', 'restore']),
  reason: z.string().min(1),
  committedAt: z.date(),
  before: entrySchema.nullable(),
  after: entrySchema,
});
export const scoreSchema = z.object({
  teamId: id,
  regionId: z.uuid(),
  entryId: z.uuid(),
  seasonId: z.uuid(),
  factVersion: z.number().int().positive(),
  generationId: z.string().min(1),
  scoringPolicyId: z.uuid(),
  scoringPolicyRevision: z.number().int().positive(),
  pointsPerPax: z.number().int().nonnegative().safe(),
});
export const outboxSchema = z.object({
  automatic: z.boolean().optional(),
  actorUserId: id.optional(),
  teamId: id,
  regionId: z.uuid(),
  operationKey: z.string().min(1),
  entryId: z.uuid(),
  desiredRevision: z.number().int().positive(),
  desiredGenerationId: z.string().min(1).optional(),
  destination: id.optional(),
  kind: z.literal('entry-summary'),
  status: z.literal('pending'),
  createdAt: z.date(),
});

export function createEntryRepository(db: Db) {
  const entries = db.collection<Entry>('entries');
  const scope = (context: WorkspaceContext) => {
    assertWorkspaceContext(context);
    return { teamId: context.teamId, regionId: context.regionId };
  };
  const decode = async (value: unknown, session?: ClientSession) =>
    value === null ? null : publishedEntry(db, entrySchema.parse(value), session);
  return {
    async get(context: WorkspaceContext, entryId: string, session?: ClientSession) {
      return decode(await entries.findOne({ ...scope(context), entryId }, { session }), session);
    },
    async byReference(
      context: WorkspaceContext,
      reference: { aoId: string; localDate: string; localStartTime: string },
      session?: ClientSession,
    ) {
      return decode(
        await entries.findOne(
          {
            ...scope(context),
            'workoutReference.aoId': reference.aoId,
            'workoutReference.localDate': reference.localDate,
            'workoutReference.localStartTime': reference.localStartTime,
          },
          { session },
        ),
        session,
      );
    },
    async bySource(
      context: WorkspaceContext,
      source: z.infer<typeof sourceSchema>,
      session?: ClientSession,
    ) {
      const raw = await db
        .collection('entrySources')
        .findOne(
          { ...scope(context), channelId: source.channelId, messageTs: source.messageTs },
          { session },
        );
      if (!raw) return null;
      const link = sourceSchema.extend({ entryId: z.uuid() }).parse(raw);
      return decode(
        await entries.findOne({ ...scope(context), entryId: link.entryId }, { session }),
        session,
      );
    },
    async linkSource(
      context: WorkspaceContext,
      source: z.infer<typeof sourceSchema>,
      entryId: string,
      session: ClientSession,
    ) {
      await db.collection('entrySources').insertOne(
        {
          ...sourceSchema.parse(source),
          ...scope(context),
          entryId,
          attachedBy: context.actorUserId,
          attachedAt: new Date(),
        },
        { session },
      );
    },
    async receipt(context: WorkspaceContext, operationKey: string, session?: ClientSession) {
      const raw = await db
        .collection('operationReceipts')
        .findOne({ ...scope(context), operationKey }, { session });
      return raw ? receiptSchema.parse(raw) : null;
    },
    async save(
      context: WorkspaceContext,
      before: Entry | null,
      after: Entry,
      session: ClientSession,
    ) {
      if (!before) await entries.insertOne(entrySchema.parse(after), { session });
      else {
        const result = await entries.replaceOne(
          {
            ...scope(context),
            entryId: before.entryId,
            version: before.version,
            status: before.status,
          },
          entrySchema.parse(after),
          { session },
        );
        if (result.matchedCount !== 1) throw new Error('VERSION_CONFLICT');
      }
    },
    async recordReceipt(context: WorkspaceContext, receipt: SaveReceipt, session: ClientSession) {
      await db
        .collection('operationReceipts')
        .insertOne(receiptSchema.parse({ ...receipt, ...scope(context) }), { session });
    },
    async recordEffects(
      context: WorkspaceContext,
      before: Entry | null,
      after: Entry,
      receipt: SaveReceipt,
      reason: string,
      destination: string | undefined,
      source: z.infer<typeof sourceSchema> | undefined,
      session: ClientSession,
      action?: 'archive' | 'restore',
    ) {
      const tenant = scope(context);
      await db.collection('entryRevisions').insertOne(
        revisionSchema.parse({
          ...tenant,
          entryId: after.entryId,
          version: after.version,
          actorUserId: context.actorUserId,
          operationKey: receipt.operationKey,
          action: action ?? (before ? 'modify' : 'create'),
          reason,
          committedAt: receipt.committedAt,
          before,
          after,
        }),
        { session },
      );
      await db.collection('entryScoreGenerations').insertOne(
        scoreSchema.parse({
          ...tenant,
          entryId: after.entryId,
          seasonId: after.seasonId,
          factVersion: after.version,
          generationId: after.generationId,
          scoringPolicyId: after.scoringPolicyId,
          scoringPolicyRevision: after.scoringPolicyRevision,
          pointsPerPax: after.pointsPerPax,
        }),
        { session },
      );
      if (source)
        await db
          .collection('entrySources')
          .insertOne(
            { ...sourceSchema.parse(source), ...tenant, entryId: after.entryId },
            { session },
          );
      if (destination)
        await db.collection('messageOutbox').insertOne(
          outboxSchema.parse({
            ...tenant,
            operationKey: receipt.operationKey,
            automatic: isAutomationContext(context),
            actorUserId: context.actorUserId,
            entryId: after.entryId,
            desiredRevision: after.version,
            desiredGenerationId: after.generationId,
            destination,
            kind: 'entry-summary',
            status: 'pending',
            createdAt: receipt.committedAt,
          }),
          { session },
        );
    },
  };
}
