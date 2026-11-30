import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from '../../../src/modules/workspace-foundation/admin-settings.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('admin Save/Cancel preserves final admin, current versions, tenant isolation and audit', async () => {
  const s = await manualDatabase();
  try {
    await provisionAdminSettingsIndexes(s.db);
    let clock = s.now;
    const provider = createAdminSettingsProvider(s.db, s.contexts, () => clock);
    const a = await provider.open(s.context),
      stale = await provider.open(s.context);
    await assert.rejects(provider.get(s.other, a._id), /NOT_FOUND_OR_FORBIDDEN/);
    await assert.rejects(provider.save(s.context, a._id, [], s.slack), /FINAL_ADMIN_REQUIRED/);
    for (const user of ['UFOREIGN', 'UINACTIVE', 'UBOT'])
      await assert.rejects(
        provider.save(s.context, a._id, ['UADMIN', user], s.slack),
        /eligible local/,
      );
    const saved = await provider.save(s.context, a._id, ['UADMIN', 'UOTHER'], s.slack);
    assert.equal(saved.adminRevision, 1);
    const removingSelf = await provider.open(s.context);
    await assert.rejects(
      provider.save(s.context, removingSelf._id, ['UOTHER'], {
        users: {
          info: async (args) => {
            const response = await s.slack.users.info(args);
            return { ...response, user: { ...response.user, deleted: args.user === 'UOTHER' } };
          },
        },
      }),
      /eligible local/,
    );
    assert.deepEqual((await provider.load(s.context)).adminUserIds, ['UADMIN', 'UOTHER']);
    assert.equal((await provider.load(s.context)).adminRevision, 1);

    await assert.rejects(
      provider.save(s.context, a._id, ['UADMIN'], s.slack),
      /ADMIN_DRAFT_CLOSED/,
    );
    await assert.rejects(
      provider.save(s.context, stale._id, ['UADMIN'], s.slack),
      /ADMIN_REVISION_CONFLICT/,
    );
    assert.equal((await provider.load(s.context)).adminUserIds.length, 2);
    await provider.cancel(s.context, stale._id);
    await provider.cancel(s.context, stale._id);
    await assert.rejects(
      provider.save(s.context, stale._id, ['UADMIN'], s.slack),
      /ADMIN_DRAFT_CLOSED/,
    );
    const cancelled = await provider.open(s.other);
    await assert.rejects(
      provider.get(s.context, cancelled._id),
      /ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN/,
    );
    await provider.cancel(s.other, cancelled._id);
    assert.equal((await provider.load(s.other)).adminRevision, 1);
    const expired = await provider.open(s.other);
    clock = new Date(clock.getTime() + 31 * 60_000);
    await assert.rejects(
      provider.save(s.other, expired._id, ['UADMIN'], s.slack),
      /ADMIN_DRAFT_EXPIRED/,
    );
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await assert.rejects(provider.get(foreign, a._id), /ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN/);
    assert.equal((await provider.load(foreign)).adminRevision, 0);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
    const audit = await s.db.collection('adminSettingsAudit').findOne({ teamId: 'TONE' });
    assert.deepEqual(audit?.before, ['UADMIN']);
    assert.deepEqual(audit?.after, ['UADMIN', 'UOTHER']);
    assert.ok(audit);
    const { _id, ...duplicateAudit } = audit;
    await assert.rejects(s.db.collection('adminSettingsAudit').insertOne(duplicateAudit), /E11000/);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('two admin sessions serialize revocation and cannot use stale Home state to restore rights', async () => {
  const s = await manualDatabase();
  try {
    await provisionAdminSettingsIndexes(s.db);
    const provider = createAdminSettingsProvider(s.db, s.contexts, () => s.now);
    await provider.save(
      s.context,
      (await provider.open(s.context))._id,
      ['UADMIN', 'UOTHER'],
      s.slack,
    );
    const revoked = await provider.open(s.context);
    const current = await provider.open(s.other);
    const first = s.client.startSession();
    try {
      first.startTransaction();
      await s.db
        .collection('regions')
        .updateOne({ teamId: 'TONE' }, { $inc: { authorizationFence: 1 } }, { session: first });
      let requested!: () => void;
      const ready = new Promise<void>((resolve) => {
        requested = resolve;
      });
      const pending = provider.save(s.context, revoked._id, ['UADMIN'], {
        users: {
          info: async (args) => {
            requested();
            return s.slack.users.info(args);
          },
        },
      });
      const denied = assert.rejects(pending, /NOT_FOUND_OR_FORBIDDEN/);
      await ready;
      await s.db
        .collection('regions')
        .updateOne(
          { teamId: 'TONE' },
          { $set: { adminUserIds: ['UOTHER'], adminRevision: 2 } },
          { session: first },
        );
      await first.commitTransaction();
      await denied;
    } finally {
      await first.endSession();
    }
    await assert.rejects(provider.cancel(s.context, revoked._id), /NOT_FOUND_OR_FORBIDDEN/);
    assert.deepEqual((await provider.load(s.other)).adminUserIds, ['UOTHER']);
    await assert.rejects(
      provider.save(s.other, current._id, ['UADMIN', 'UOTHER'], s.slack),
      /ADMIN_REVISION_CONFLICT/,
    );
    const last = await provider.open(s.other);
    await assert.rejects(provider.save(s.other, last._id, [], s.slack), /FINAL_ADMIN_REQUIRED/);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('durable admin queue rolls back on enqueue failure, commits once across replay and retains failed proposals', async () => {
  const s = await manualDatabase();
  try {
    await provisionAdminSettingsIndexes(s.db);
    let clock = s.now;
    const provider = createAdminSettingsProvider(s.db, s.contexts, () => clock);
    const d = await provider.open(s.context);
    await assert.rejects(
      provider.queue(s.context, d._id, ['UADMIN', 'UOTHER'], async () => {
        throw new Error('QUEUE_OFFLINE');
      }),
      /QUEUE_OFFLINE/,
    );
    assert.equal((await provider.get(s.context, d._id)).status, 'editing');
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'admin-settings-save' }),
      0,
    );
    const queued = await provider.queue(
      s.context,
      d._id,
      ['UADMIN', 'UOTHER'],
      s.operations.enqueue,
    );
    assert.ok(queued.operationKey);
    assert.equal(
      (await provider.queue(s.context, d._id, ['UADMIN', 'UOTHER'], s.operations.enqueue))
        .operationKey,
      queued.operationKey,
    );
    assert.match((await provider.latestOutcome(s.context)) ?? '', /pending/);
    await assert.rejects(provider.open(s.context), /ADMIN_SAVE_PENDING/);
    await provider.cancel(s.context, d._id);
    assert.equal((await provider.get(s.context, d._id)).status, 'queued');
    await assert.rejects(
      provider.forOperation({
        teamId: 'TTWO',
        regionId: s.context.regionId,
        payloadRef: d._id,
        operationKey: queued.operationKey,
      }),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    assert.equal(
      (await provider.commit(s.context, d._id, queued.operationKey, s.slack)).status,
      'saved',
    );
    assert.equal(
      (await provider.commit(s.context, d._id, queued.operationKey, s.slack)).status,
      'saved',
    );
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
    clock = new Date(clock.getTime() + 1000);
    const bad = await provider.open(s.context);
    const badJob = await provider.queue(s.context, bad._id, ['UBOT'], s.operations.enqueue);
    assert.ok(badJob.operationKey);
    await assert.rejects(
      provider.commit(s.context, bad._id, badJob.operationKey, s.slack),
      /eligible local/,
    );
    await provider.fail(
      s.context,
      bad._id,
      badJob.operationKey,
      'New admins must be active human members of this workspace.',
    );
    assert.match((await provider.latestOutcome(s.context)) ?? '', /not saved/);
    const retry = await provider.open(s.context);
    assert.deepEqual(retry.adminUserIds, ['UBOT']);
    assert.match(retry.error ?? '', /active human/);
    assert.equal(retry.expectedRevision, 1);
    await provider.cancel(s.context, retry._id);
    clock = new Date(clock.getTime() + 1000);
    const remove = await provider.open(s.context);
    const removeJob = await provider.queue(s.context, remove._id, ['UOTHER'], s.operations.enqueue);
    assert.ok(removeJob.operationKey);
    await provider.commit(s.context, remove._id, removeJob.operationKey, s.slack);
    assert.equal(
      (await provider.commit(s.context, remove._id, removeJob.operationKey, s.slack)).status,
      'saved',
    );
    await assert.rejects(provider.load(s.context), /NOT_FOUND_OR_FORBIDDEN/);
    assert.match((await provider.latestOutcome(s.context)) ?? '', /admins saved/);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});

test('queued admin saves recheck revoked roles and terminal jobs recover their preserved proposal after restart', async () => {
  const s = await manualDatabase();
  try {
    await provisionAdminSettingsIndexes(s.db);
    let clock = s.now;
    const provider = createAdminSettingsProvider(s.db, s.contexts, () => clock);
    await provider.save(
      s.context,
      (await provider.open(s.context))._id,
      ['UADMIN', 'UOTHER'],
      s.slack,
    );
    clock = new Date(clock.getTime() + 1000);
    const revoked = await provider.open(s.context);
    const queued = await provider.queue(
      s.context,
      revoked._id,
      ['UADMIN', 'UOTHER'],
      s.operations.enqueue,
    );
    assert.ok(queued.operationKey);
    await provider.save(s.other, (await provider.open(s.other))._id, ['UOTHER'], s.slack);
    await assert.rejects(
      provider.commit(s.context, revoked._id, queued.operationKey, s.slack),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    await provider.fail(s.context, revoked._id, queued.operationKey, 'Your admin access changed.');
    assert.match((await provider.latestOutcome(s.context)) ?? '', /not saved/);
    assert.deepEqual((await provider.load(s.other)).adminUserIds, ['UOTHER']);
    clock = new Date(clock.getTime() + 1000);
    const interrupted = await provider.open(s.other);
    const interruptedJob = await provider.queue(
      s.other,
      interrupted._id,
      ['UOTHER'],
      s.operations.enqueue,
    );
    assert.ok(interruptedJob.operationKey);
    await s.db
      .collection('operationalJobs')
      .updateOne({ operationKey: interruptedJob.operationKey }, { $set: { status: 'failed' } });
    assert.match((await provider.latestOutcome(s.other)) ?? '', /previous save did not complete/);
    assert.equal(
      (await provider.commit(s.other, interrupted._id, interruptedJob.operationKey, s.slack))
        .status,
      'failed',
    );
    const resumed = await provider.open(s.other);
    assert.deepEqual(resumed.adminUserIds, ['UOTHER']);
    assert.match(resumed.error ?? '', /preserved proposal/);
    await assert.rejects(
      provider.commit(s.other, interrupted._id, 'foreign-key', s.slack),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    await provider.cancel(s.other, resumed._id);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});
