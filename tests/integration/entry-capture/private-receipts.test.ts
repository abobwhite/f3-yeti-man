import assert from 'node:assert/strict';
import test from 'node:test';
import { createPrivateReceiptRepository } from '../../../src/modules/entry-capture/private-receipts.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('receipt intent commits with queue acceptance, isolates tenants and leases, and never reclaims an uncertain send', async () => {
  const s = await manualDatabase();
  try {
    const { draft } = await s.capture.open(s.context, 'CAO', s.slack);
    const queued = await s.capture.submit(
      s.context,
      draft._id,
      draft.version,
      s.state(s.values),
      'VCLOSED',
      'private-receipt',
    );
    assert.equal(await s.db.collection('entries').countDocuments({}), 0);
    assert.equal((await s.drafts.latestSubmitted(s.context))?._id, draft._id);
    assert.equal(await s.drafts.latestSubmitted(s.other), null);
    const repo = createPrivateReceiptRepository(s.db);
    const row = await repo.next();
    assert.ok(row);
    assert.equal(row.operationKey, queued.operationKey);
    assert.equal(await repo.claim(s.other, row), null);
    const first = await repo.claim(s.context, row);
    assert.ok(first);
    assert.equal(await repo.claim(s.context, row), null);
    const takeover = await repo.claim(s.context, row, new Date(Date.now() + 31_000));
    assert.ok(takeover);
    assert.equal(await repo.sending(s.context, first), false);
    assert.equal(await repo.sending(s.context, takeover), true);
    await repo.next(new Date(Date.now() + 62_000));
    assert.equal(await repo.claim(s.context, row, new Date(Date.now() + 63_000)), null);
    assert.equal(await repo.finish(s.context, first, { status: 'delivered' }), false);
    assert.equal(
      await repo.finish(s.context, takeover, {
        status: 'delivered',
        channel: 'DPRIVATE',
        ts: '1.2',
      }),
      true,
    );
    assert.equal(await repo.next(new Date(Date.now() + 100_000)), null);
    assert.ok(queued.operationKey);
    const result = await s.capture.process(s.context, queued._id, queued.operationKey, s.slack);
    assert.equal(result.draft.status, 'saved');
    assert.equal(await s.db.collection('entries').countDocuments({}), 1);
    await s.capture.process(s.context, queued._id, queued.operationKey, s.slack);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('private receipt enqueue failure rolls back both draft submission and operation queue', async () => {
  const s = await manualDatabase();
  try {
    const { draft } = await s.capture.open(s.context, 'CAO', s.slack);
    await s.db.command({
      collMod: 'entryPrivateReceipts',
      validator: { $jsonSchema: { required: ['rejectTestReceipt'] } },
    });
    await assert.rejects(
      s.capture.submit(
        s.context,
        draft._id,
        draft.version,
        s.state(s.values),
        'VCLOSED',
        'private-receipt',
      ),
      /validation/,
    );
    assert.deepEqual(await s.drafts.get(s.context, draft._id), draft);
    assert.equal(await s.db.collection('operationalJobs').countDocuments({}), 0);
    assert.equal(await s.db.collection('entryPrivateReceipts').countDocuments({}), 0);
    assert.equal(await s.db.collection('entries').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});

test('latest recovery follows submission time rather than form creation and excludes another actor', async () => {
  const s = await manualDatabase();
  try {
    const older = await s.capture.open(s.context, 'CAO', s.slack);
    s.advance(1000);
    const newer = await s.capture.open(s.context, 'CAO', s.slack);
    await s.capture.submit(
      s.context,
      newer.draft._id,
      newer.draft.version,
      s.state(s.values),
      'VNEWER',
      'private-receipt',
    );
    assert.equal((await s.drafts.latestSubmitted(s.context))?._id, newer.draft._id);
    s.advance(1000);
    await s.capture.submit(
      s.context,
      older.draft._id,
      older.draft.version,
      s.state(s.values),
      'VOLDER',
      'private-receipt',
    );
    assert.equal((await s.drafts.latestSubmitted(s.context))?._id, older.draft._id);
    assert.equal(await s.drafts.latestSubmitted(s.other), null);
    assert.equal(await s.db.collection('entries').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});
