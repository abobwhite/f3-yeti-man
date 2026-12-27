import { type Db, ObjectId } from 'mongodb';
import { z } from 'zod';

export const backfillAuditReason = 'Season backfill from F3 Nation App';
const revisionSchema = z.object({
  _id: z.instanceof(ObjectId),
  reason: z.literal(backfillAuditReason),
  version: z.literal(1),
  teamId: z.string().min(1),
  regionId: z.uuid(),
  entryId: z.uuid(),
  after: z.object({
    teamId: z.string(),
    regionId: z.uuid(),
    entryId: z.uuid(),
    nationReference: z.object({
      linkOrigin: z.literal('manual'),
      eventInstanceId: z.number().int().positive().safe(),
    }),
  }),
});
const progressSchema = z.object({
  _id: z.literal('backfill-linked-refresh-v1'),
  cursor: z.instanceof(ObjectId).optional(),
  complete: z.boolean(),
});
type Progress = z.infer<typeof progressSchema>;

export function backfillRefreshRevision(raw: unknown) {
  const revision = revisionSchema.parse(raw);
  if (
    revision.teamId !== revision.after.teamId ||
    revision.regionId !== revision.after.regionId ||
    revision.entryId !== revision.after.entryId
  )
    throw Error('BACKFILL_REVISION_INVALID');
  return revision;
}

/** Upgrade retained #124 imports in bounded, resumable transactions without changing entry facts. */
export function createBackfillRefreshMigration(db: Db, now = () => new Date()) {
  const progress = db.collection<Progress>('ledgerMigrations');
  const id = 'backfill-linked-refresh-v1';
  let complete = false;
  return async () => {
    if (complete) return;
    await progress.updateOne({ _id: id }, { $setOnInsert: { complete: false } }, { upsert: true });
    const state = progressSchema.parse(await progress.findOne({ _id: id }));
    if (state.complete) {
      complete = true;
      return;
    }
    const rows = await db
      .collection('entryRevisions')
      .find({
        reason: backfillAuditReason,
        version: 1,
        ...(state.cursor ? { _id: { $gt: state.cursor } } : {}),
      })
      .sort({ _id: 1 })
      .limit(50)
      .toArray();
    const revisions = rows.map(backfillRefreshRevision);
    await db.client.withSession((session) =>
      session.withTransaction(async () => {
        const last = revisions.at(-1);
        const claimed = await progress.updateOne(
          { _id: id, complete: false, cursor: state.cursor ?? { $exists: false } },
          { $set: last ? { cursor: last._id } : { complete: true } },
          { session },
        );
        if (!claimed.matchedCount) return;
        for (const revision of revisions) {
          const eventInstanceId = revision.after.nationReference.eventInstanceId;
          await db.collection('nationEntryBindings').updateOne(
            {
              teamId: revision.teamId,
              regionId: revision.regionId,
              entryId: revision.entryId,
              eventInstanceId,
            },
            {
              $set: { manual: true, quiet: true },
              $min: { nextRefreshAt: now() },
            },
            { session },
          );
        }
      }),
    );
  };
}
