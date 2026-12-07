import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPrivateReceiptDelivery,
  createPrivateReceiptRepository,
} from '../../../src/modules/entry-capture/private-receipts.ts';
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
        layoutVersion: 1,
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

test('older active rejection receipts gain recovery buttons in place without another post or ledger mutation', async () => {
  const s = await manualDatabase();
  try {
    const first = await s.capture.open(s.context, 'CAO', s.slack);
    const queued = await s.capture.submit(
      s.context,
      first.draft._id,
      1,
      s.state(s.values),
      'VSAVE',
      'private-receipt',
    );
    assert.ok(queued.operationKey);
    await s.capture.process(s.context, queued._id, queued.operationKey, s.slack);
    await s.db
      .collection('entryPrivateReceipts')
      .updateOne({ _id: queued.operationKey }, { $set: { status: 'delivered', layoutVersion: 1 } });
    const proposal = await s.capture.open(s.context, 'CAO', s.slack);
    const duplicate = await s.capture.submit(
      s.context,
      proposal.draft._id,
      1,
      s.state({ ...s.values, temperatureF: '-10' }),
      'VFAIL',
      'private-receipt',
    );
    assert.ok(duplicate.operationKey);
    await s.capture.process(s.context, duplicate._id, duplicate.operationKey, s.slack);
    const priorDraft = await s.drafts.get(s.context, duplicate._id);
    const priorEntry = await s.db.collection('entries').findOne({ teamId: s.context.teamId });
    await s.db.collection('entryPrivateReceipts').updateOne(
      { _id: duplicate.operationKey },
      {
        $set: {
          status: 'delivered',
          channel: 'DPRIVATE',
          ts: '1.2',
          text: `Legacy recovery: /yeti resume ${duplicate._id}`,
        },
        $unset: { layoutVersion: '' },
      },
    );
    const updates: {
      reference: { channel: string; ts: string };
      text: string;
      blocks: unknown[];
    }[] = [];
    const repository = createPrivateReceiptRepository(s.db);
    const worker = createPrivateReceiptDelivery({
      repository,
      resolve: async () => s.context,
      load: (context, row) => s.drafts.get(context, row.draftId),
      authorize: s.contexts.assertActive,
      confirmation: async () => ({ text: 'Saved.' }),
      reserve: async () => 0,
      post: async () => {
        throw new Error('Must update the existing receipt');
      },
      update: async (_context, reference, text, blocks) => {
        updates.push({ reference, text, blocks });
      },
    });
    await worker.runOnce();
    assert.equal(updates.length, 1);
    assert.deepEqual(updates[0].reference, { channel: 'DPRIVATE', ts: '1.2' });
    assert.match(JSON.stringify(updates[0].blocks), /yeti_entry_resume/);
    assert.doesNotMatch(updates[0].text, /\/yeti/);
    await worker.runOnce();
    assert.equal(updates.length, 1);
    assert.equal(await repository.next(), null);
    assert.deepEqual(await s.drafts.get(s.context, duplicate._id), priorDraft);
    assert.deepEqual(
      await s.db.collection('entries').findOne({ teamId: s.context.teamId }),
      priorEntry,
    );
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('entryPrivateReceipts').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});
