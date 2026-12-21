import { randomUUID } from 'node:crypto';
import { type ClientSession, type Db, MongoServerError } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import type { WeatherAddition } from '../workspace-foundation/f3-nation/weather-write.ts';
import { nationFactFingerprint } from './nation-edit-rules.ts';
import { nationTargetSchema } from './nation-target.ts';

export const nationEditRequestSchema = z.object({
  operationId: z.uuid(),
  target: nationTargetSchema,
  configurationRevision: z.number().int().positive(),
  eventInstanceId: z.number().int().positive(),
  entryVersion: z.number().int().nonnegative(),
  factFingerprint: z.string().length(64),
  weatherFingerprint: z.string().length(64),
  temperatureF: z.number().min(-40).max(120).optional(),
});
export type NationEditRequest = z.infer<typeof nationEditRequestSchema>;
export type NationEditOperation = NationEditRequest & {
  _id: string;
  teamId: string;
  regionId: string;
  actorUserId: string;
  payloadHash: string;
  status: 'pending' | 'processing' | 'succeeded' | 'review' | 'uncertain';
  remoteStarted: boolean;
  remoteComplete: boolean;
  writeInput?: WeatherAddition;
  leaseId?: string;
  leaseUntil?: Date;
  availableAt: Date;
  createdAt: Date;
  resultCode?: string;
  entryId?: string;
};
export async function provisionNationEditIndexes(db: Db) {
  await db
    .collection('nationEditOperations')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, actorUserId: 1, operationId: 1 }, unique: true },
      { key: { status: 1, availableAt: 1, leaseUntil: 1 } },
    ]);
}
export function createNationEditRepository(db: Db, now = () => new Date()) {
  const rows = db.collection<NationEditOperation>('nationEditOperations');
  const weatherLocks = db.collection<{ _id: string; operationId: string }>('nationWeatherWrites');
  function scope(c: WorkspaceContext) {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  }
  const atomic = <T>(work: (session: ClientSession) => Promise<T>) =>
    db.client.withSession((session) =>
      session.withTransaction(() => work(session), { timeoutMS: 10000 }),
    );
  const owned = (row: NationEditOperation) => ({
    _id: row._id,
    teamId: row.teamId,
    regionId: row.regionId,
    actorUserId: row.actorUserId,
    leaseId: row.leaseId,
    status: 'processing' as const,
  });
  return {
    async submit(context: WorkspaceContext, raw: NationEditRequest) {
      const input = nationEditRequestSchema.parse(raw),
        tenant = scope(context),
        payloadHash = nationFactFingerprint(input);
      const row: NationEditOperation = {
        ...input,
        ...tenant,
        _id: input.operationId,
        payloadHash,
        status: 'pending',
        remoteStarted: false,
        remoteComplete: false,
        availableAt: now(),
        createdAt: now(),
      };
      try {
        await rows.insertOne(row);
        return row;
      } catch (error) {
        if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
      }
      const previous = await rows.findOne({ _id: row._id, ...tenant });
      if (!previous || previous.payloadHash !== payloadHash)
        throw new Error('OPERATION_KEY_CONFLICT');
      return previous;
    },
    async get(context: WorkspaceContext, id: string) {
      const row = await rows.findOne({ _id: z.uuid().parse(id), ...scope(context) });
      if (!row) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      return row;
    },
    async latest(context: WorkspaceContext) {
      const row = await rows.findOne(
        { ...scope(context), 'target.backfill': { $exists: false } },
        { sort: { createdAt: -1, operationId: -1 } },
      );
      if (!row) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      return row;
    },
    async claim() {
      const leaseId = randomUUID();
      return rows.findOneAndUpdate(
        {
          $or: [
            { status: 'pending', availableAt: { $lte: now() } },
            { status: 'processing', leaseUntil: { $lte: now() } },
          ],
        },
        { $set: { status: 'processing', leaseId, leaseUntil: new Date(now().getTime() + 120000) } },
        { returnDocument: 'after', sort: { availableAt: 1 } },
      );
    },
    async renew(row: NationEditOperation) {
      await rows.updateOne(owned(row), {
        $set: { leaseUntil: new Date(now().getTime() + 120000) },
      });
    },
    async writing(row: NationEditOperation, writeInput: WeatherAddition) {
      try {
        await atomic(async (session) => {
          await weatherLocks.updateOne(
            { _id: String(writeInput.eventInstanceId), operationId: row.operationId },
            { $setOnInsert: { operationId: row.operationId } },
            { upsert: true, session },
          );
          const result = await rows.updateOne(
            { ...owned(row), remoteStarted: false, leaseUntil: { $gt: now() } },
            { $set: { remoteStarted: true, writeInput } },
            { session },
          );
          if (result.matchedCount !== 1) throw new Error('NATION_OPERATION_CHANGED');
        });
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000)
          throw new Error('NATION_WRITE_IN_PROGRESS');
        throw error;
      }
      row.remoteStarted = true;
      row.writeInput = writeInput;
    },
    async noWrite(row: NationEditOperation) {
      await atomic(async (session) => {
        const result = await rows.updateOne(
          owned(row),
          {
            $set: { remoteStarted: false },
            $unset: { writeInput: '' },
          },
          { session },
        );
        if (result.matchedCount !== 1) throw new Error('NATION_OPERATION_CHANGED');
        await weatherLocks.deleteOne(
          { _id: String(row.eventInstanceId), operationId: row.operationId },
          { session },
        );
      });
      row.remoteStarted = false;
      delete row.writeInput;
    },
    async confirmed(row: NationEditOperation) {
      await atomic(async (session) => {
        const result = await rows.updateOne(
          { ...owned(row), leaseUntil: { $gt: now() } },
          { $set: { remoteComplete: true } },
          { session },
        );
        if (result.matchedCount !== 1) throw new Error('NATION_OPERATION_CHANGED');
        await weatherLocks.deleteOne(
          { _id: String(row.eventInstanceId), operationId: row.operationId },
          { session },
        );
      });
      row.remoteComplete = true;
    },
    /** The result commits with the ledger, so recovery never depends on an obsolete modal/source pointer. */
    async accepted(row: NationEditOperation, entryId: string, session: ClientSession) {
      const result = await rows.updateOne(
        { ...owned(row), remoteComplete: true, leaseUntil: { $gt: now() } },
        {
          $set: { status: 'succeeded', resultCode: 'accepted', entryId },
          $unset: { leaseId: '', leaseUntil: '' },
        },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('NATION_OPERATION_CHANGED');
    },
    async finish(
      row: NationEditOperation,
      status: NationEditOperation['status'],
      resultCode: string,
      entryId?: string,
    ) {
      await rows.updateOne(owned(row), {
        $set: { status, resultCode: resultCode.slice(0, 100), ...(entryId ? { entryId } : {}) },
        $unset: { leaseId: '', leaseUntil: '' },
      });
    },
    async recover(context: WorkspaceContext, id: string) {
      const row = await this.get(context, id);
      if (
        row.status === 'uncertain' ||
        (row.status === 'review' && (row.remoteComplete || row.remoteStarted))
      )
        await rows.updateOne(
          { _id: row._id, ...scope(context), status: row.status },
          { $set: { status: 'pending', availableAt: now() }, $unset: { resultCode: '' } },
        );
      return this.get(context, id);
    },
  };
}
