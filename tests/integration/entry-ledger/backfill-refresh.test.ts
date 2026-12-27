import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import {
  backfillAuditReason,
  createBackfillRefreshMigration,
} from '../../../src/modules/entry-ledger/backfill-refresh-migration.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('legacy import refresh upgrades checkpoint, resume concurrently and preserve tenant and entry history', async () => {
  const f = await manualDatabase();
  try {
    const revisions = Array.from({ length: 51 }, (_, index) => {
      const entryId = crypto.randomUUID();
      const teamId = index % 2 ? 'TONE' : 'TTWO';
      const after = {
        teamId,
        regionId: f.context.regionId,
        entryId,
        nationReference: { linkOrigin: 'manual', eventInstanceId: index + 1 },
      };
      return {
        _id: new ObjectId(),
        reason: backfillAuditReason,
        version: 1,
        teamId,
        regionId: f.context.regionId,
        entryId,
        after,
      };
    });
    await f.db.collection('entryRevisions').insertMany(revisions);
    await f.db.collection('nationEntryBindings').insertMany(
      revisions.map((row) => ({
        _id: `${row.teamId}:${row.regionId}:${row.after.nationReference.eventInstanceId}`,
        teamId: row.teamId,
        regionId: row.regionId,
        entryId: row.entryId,
        eventInstanceId: row.after.nationReference.eventInstanceId,
        generation: 4,
      })),
    );
    await f.db.collection('nationEntryBindings').insertOne({
      _id: 'unrelated',
      teamId: 'TOTHER',
      regionId: f.context.regionId,
      entryId: revisions[0].entryId,
      eventInstanceId: 1,
      generation: 8,
    });
    const before = await f.db.collection('entryRevisions').find().sort({ _id: 1 }).toArray();
    const first = createBackfillRefreshMigration(f.db, () => f.now);
    await f.db.command({
      collMod: 'nationEntryBindings',
      validator: { $or: [{ eventInstanceId: { $ne: 2 } }, { quiet: { $ne: true } }] },
    });
    await assert.rejects(first(), /validation/i);
    assert.equal(await f.db.collection('nationEntryBindings').countDocuments({ quiet: true }), 0);
    assert.equal((await f.db.collection('ledgerMigrations').findOne())?.cursor, undefined);
    await f.db.command({ collMod: 'nationEntryBindings', validator: {} });
    await first();
    assert.equal(
      await f.db.collection('nationEntryBindings').countDocuments({ quiet: true, manual: true }),
      50,
    );
    const resumed = createBackfillRefreshMigration(f.db, () => f.now);
    await Promise.all([first(), resumed()]);
    await resumed();
    assert.equal(
      await f.db.collection('nationEntryBindings').countDocuments({ quiet: true, manual: true }),
      51,
    );
    assert.equal(
      await f.db.collection('nationEntryBindings').countDocuments({ generation: 4 }),
      51,
    );
    assert.equal(
      (await f.db.collection('nationEntryBindings').findOne({ _id: 'unrelated' } as never))?.quiet,
      undefined,
    );
    assert.deepEqual(
      await f.db.collection('entryRevisions').find().sort({ _id: 1 }).toArray(),
      before,
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
    await first();
    assert.equal(await f.db.collection('nationEntryBindings').countDocuments({ quiet: true }), 51);
  } finally {
    await f.harness.close();
  }
});

test('an invalid stored import prevents advancing the upgrade checkpoint or changing bindings', async () => {
  const f = await manualDatabase();
  try {
    const entryId = crypto.randomUUID();
    await f.db.collection('entryRevisions').insertOne({
      reason: backfillAuditReason,
      version: 1,
      teamId: 'TONE',
      regionId: f.context.regionId,
      entryId,
      after: {
        teamId: 'TTWO',
        regionId: f.context.regionId,
        entryId,
        nationReference: { linkOrigin: 'manual', eventInstanceId: 1 },
      },
    });
    const upgrade = createBackfillRefreshMigration(f.db);
    await assert.rejects(upgrade(), /BACKFILL_REVISION_INVALID/);
    assert.equal((await f.db.collection('ledgerMigrations').findOne())?.cursor, undefined);
    assert.equal((await f.db.collection('ledgerMigrations').findOne())?.complete, false);
    assert.equal(await f.db.collection('nationEntryBindings').countDocuments(), 0);
    await f.db.collection('entryRevisions').updateOne({}, { $set: { 'after.teamId': 'TONE' } });
    await upgrade();
    await upgrade();
    assert.equal((await f.db.collection('ledgerMigrations').findOne())?.complete, true);
  } finally {
    await f.harness.close();
  }
});
