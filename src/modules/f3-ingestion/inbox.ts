import { createHash, randomUUID } from 'node:crypto';
import { type ClientSession, type Db, type MongoClient, MongoServerError } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { type SourceEvent, sourceEventSchema } from './source.ts';

const rowSchema = sourceEventSchema.omit({ eventId: true }).extend({
  _id: z.string(),
  regionId: z.uuid(),
  configurationRevision: z.number().int().positive(),
  version: z.number().int().positive(),
  status: z.enum(['pending', 'leased', 'synced', 'review', 'ignored', 'deleted']),
  nextAt: z.date(),
  attempts: z.number().int().nonnegative(),
  leaseId: z.uuid().optional(),
  leaseUntil: z.date().optional(),
  eventInstanceId: z.number().int().positive().optional(),
  entryId: z.uuid().optional(),
  code: z.string().max(80).optional(),
});
export type SourceRow = z.infer<typeof rowSchema>;
export async function provisionIngestionIndexes(db: Db) {
  await db.collection('eventInbox').createIndexes([
    { key: { teamId: 1, eventId: 1 }, unique: true },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ]);
  await db
    .collection('f3Sources')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, channelId: 1, messageTs: 1 }, unique: true },
      { key: { status: 1, nextAt: 1, leaseUntil: 1 } },
    ]);
}
export function createSourceInbox(db: Db, client: MongoClient, now = () => new Date()) {
  const sources = db.collection<SourceRow>('f3Sources');
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  const owned = (c: WorkspaceContext, r: SourceRow) => ({
    _id: r._id,
    ...scope(c),
    version: r.version,
    leaseId: r.leaseId,
    status: 'leased' as const,
  });
  return {
    async get(
      context: WorkspaceContext,
      source: { channelId: string; messageTs: string; version?: number },
    ) {
      const row = await sources.findOne({
        ...scope(context),
        channelId: source.channelId,
        messageTs: source.messageTs,
        ...(source.version === undefined ? {} : { version: source.version }),
        deleted: false,
      });
      if (!row) throw new Error('SOURCE_CHANGED');
      return rowSchema.parse(row);
    },
    async fenceManual(
      context: WorkspaceContext,
      source: { channelId: string; messageTs: string; version: number },
      session: ClientSession,
    ) {
      const result = await sources.updateOne(
        {
          ...scope(context),
          channelId: source.channelId,
          messageTs: source.messageTs,
          version: source.version,
          deleted: false,
        },
        { $inc: { deliveryFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SOURCE_CHANGED');
    },
    async confirmManual(
      context: WorkspaceContext,
      source: { channelId: string; messageTs: string; version: number },
      entryId: string,
      session: ClientSession,
    ) {
      const result = await sources.updateOne(
        {
          ...scope(context),
          channelId: source.channelId,
          messageTs: source.messageTs,
          version: source.version,
          deleted: false,
        },
        {
          $set: { entryId, status: 'synced', nextAt: new Date(now().getTime() + 300000) },
          $unset: { leaseId: '', leaseUntil: '' },
        },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SOURCE_CHANGED');
    },
    async receive(context: WorkspaceContext, raw: SourceEvent, configurationRevision: number) {
      const tenant = scope(context),
        event = sourceEventSchema.parse(raw);
      if (event.teamId !== context.teamId) throw new Error('SOURCE_TENANT_MISMATCH');
      const session = client.startSession();
      try {
        return await session.withTransaction(async () => {
          await db.collection('eventInbox').insertOne(
            {
              ...tenant,
              eventId: event.eventId,
              expiresAt: new Date(now().getTime() + 30 * 86400000),
            },
            { session },
          );
          const identity = { ...tenant, channelId: event.channelId, messageTs: event.messageTs };
          const previous = await sources.findOne(identity, { session });
          if (previous && (previous.deleted || previous.order >= event.order))
            return 'obsolete' as const;
          const row = rowSchema.parse({
            ...event,
            ...tenant,
            _id:
              previous?._id ?? createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
            configurationRevision,
            version: (previous?.version ?? 0) + 1,
            status: event.deleted ? 'deleted' : 'pending',
            nextAt: now(),
            attempts: 0,
            ...(previous?.eventInstanceId ? { eventInstanceId: previous.eventInstanceId } : {}),
            ...(previous?.entryId ? { entryId: previous.entryId } : {}),
          });
          if (previous)
            await sources.replaceOne(
              { _id: previous._id, ...tenant, version: previous.version },
              row,
              { session },
            );
          else await sources.insertOne(row, { session });
          return 'accepted' as const;
        });
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) return 'duplicate' as const;
        throw error;
      } finally {
        await session.endSession();
      }
    },
    /** Operational inventory only. Worker re-establishes the installed tenant and current config. */
    async claim() {
      const current = now();
      const raw = await sources.findOneAndUpdate(
        {
          status: { $in: ['pending', 'leased', 'synced', 'review'] },
          nextAt: { $lte: current },
          $or: [{ leaseUntil: { $exists: false } }, { leaseUntil: { $lte: current } }],
        },
        {
          $set: {
            status: 'leased',
            leaseId: randomUUID(),
            leaseUntil: new Date(current.getTime() + 120000),
          },
          $inc: { attempts: 1 },
        },
        { sort: { nextAt: 1 }, returnDocument: 'after' },
      );
      return raw ? rowSchema.parse(raw) : null;
    },
    async renew(context: WorkspaceContext, row: SourceRow) {
      await sources.updateOne(
        { ...owned(context, row), deleted: false, leaseUntil: { $gt: now() } },
        { $set: { leaseUntil: new Date(now().getTime() + 120000) } },
      );
    },
    async fence(context: WorkspaceContext, row: SourceRow, session: ClientSession) {
      const result = await sources.updateOne(
        { ...owned(context, row), deleted: false, leaseUntil: { $gt: now() } },
        { $inc: { commitFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SOURCE_CHANGED');
    },
    /** Operational suppression after uninstall/mapping replacement; never touches competition data. */
    async suppress(row: SourceRow, code: string) {
      await sources.updateOne(
        {
          _id: row._id,
          teamId: row.teamId,
          regionId: row.regionId,
          version: row.version,
          leaseId: row.leaseId,
        },
        { $set: { status: 'ignored', code }, $unset: { leaseId: '', leaseUntil: '' } },
      );
    },
    async fenceResult(
      context: WorkspaceContext,
      source: { channelId: string; messageTs: string; version: number },
      session: ClientSession,
    ) {
      const result = await sources.updateOne(
        {
          ...scope(context),
          channelId: source.channelId,
          messageTs: source.messageTs,
          version: source.version,
          deleted: false,
          status: { $nin: ['ignored', 'deleted'] },
        },
        { $inc: { deliveryFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SOURCE_CHANGED');
    },
    async finish(
      context: WorkspaceContext,
      row: SourceRow,
      status: SourceRow['status'],
      code: string,
      delay: number,
      eventInstanceId?: number,
      entryId?: string,
    ) {
      await sources.updateOne(owned(context, row), {
        $set: {
          status,
          code: code.slice(0, 80),
          nextAt: new Date(now().getTime() + delay),
          ...(eventInstanceId ? { eventInstanceId } : {}),
          ...(entryId ? { entryId } : {}),
        },
        $unset: { leaseId: '', leaseUntil: '' },
      });
    },
  };
}
