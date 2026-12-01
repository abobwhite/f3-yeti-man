import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from '../../../src/modules/workspace-foundation/admin-settings.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

const profile = (admin = true) => ({
  ok: true,
  user: {
    id: 'UOTHER',
    team_id: 'TONE',
    deleted: false,
    is_bot: false,
    is_app_user: false,
    is_admin: admin,
  },
});
test('Slack admins configure and designate ordinary members without copying inherited access into the admin list', async () => {
  const s = await manualDatabase();
  try {
    let current = profile(),
      calls = 0,
      inTransaction = false;
    const provider = createWorkspaceContextProvider(s.db, s.client, 'AAPP', {
      lookup: async () => {
        assert.equal(inTransaction, false);
        calls++;
        return current;
      },
    });
    const c = await provider.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    await provider.requireAdmin(c);
    calls = 0;
    await provider.withAdminCommit(c, async (session) => {
      inTransaction = true;
      try {
        await provider.requireAdmin(c, session);
        await provider.requireAdmin(c, session);
      } finally {
        inTransaction = false;
      }
    });
    assert.equal(calls, 1);
    assert.deepEqual((await s.db.collection('regions').findOne({ teamId: 'TONE' }))?.adminUserIds, [
      'UADMIN',
    ]);
    await provisionAdminSettingsIndexes(s.db);
    const settings = createAdminSettingsProvider(s.db, provider);
    const draft = await settings.open(c);
    await settings.save(c, draft._id, ['UADMIN', 'UPAX'], s.slack);
    assert.deepEqual((await s.db.collection('regions').findOne({ teamId: 'TONE' }))?.adminUserIds, [
      'UADMIN',
      'UPAX',
    ]);
    assert.equal((await s.db.collection('adminSettingsAudit').findOne({}))?.actorUserId, 'UOTHER');
    current = profile(false);
    await assert.rejects(provider.requireAdmin(c), /NOT_FOUND_OR_FORBIDDEN/);
    await assert.rejects(
      provider.withAdminCommit(c, async () => true),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    const delegated = await provider.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UPAX',
      appId: 'AAPP',
    });
    await provider.withAdminCommit(delegated, async (session) =>
      provider.requireAdmin(delegated, session),
    );
  } finally {
    await s.harness.close();
  }
});
test('role demotion is checked again outside the transaction on automatic retries and expired proofs roll back writes', async () => {
  const s = await manualDatabase();
  try {
    let current = profile(),
      calls = 0,
      clock = 0;
    const provider = createWorkspaceContextProvider(s.db, s.client, 'AAPP', {
      lookup: async () => {
        calls++;
        return current;
      },
      now: () => clock,
    });
    const c = await provider.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    await assert.rejects(
      provider.withAdminCommit(c, async (session) => {
        await s.db.collection('roleProbe').insertOne({ value: 'uncommitted' }, { session });
        current = profile(false);
        throw new MongoServerError({
          errmsg: 'Retry role after real transaction abort',
          code: 112,
          errorLabels: ['TransientTransactionError'],
        });
      }),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    assert.equal(calls, 2);
    assert.equal(await s.db.collection('roleProbe').countDocuments({}), 0);
    current = profile();
    await assert.rejects(
      provider.withAdminCommit(c, async (session) => {
        await s.db.collection('roleProbe').insertOne({ value: 'expired' }, { session });
        clock += 10001;
      }),
      /ADMIN_AUTHORIZATION_EXPIRED/,
    );
    assert.equal(await s.db.collection('roleProbe').countDocuments({}), 0);
    const session = s.client.startSession();
    try {
      await assert.rejects(provider.requireAdmin(c, session), /NOT_FOUND_OR_FORBIDDEN/);
    } finally {
      await session.endSession();
    }
  } finally {
    await s.harness.close();
  }
});
test('foreign, inactive and failed Slack lookups fail closed for inherited access', async () => {
  const s = await manualDatabase();
  try {
    let response: unknown;
    const provider = createWorkspaceContextProvider(s.db, s.client, 'AAPP', {
      lookup: async () => {
        if (response instanceof Error) throw response;
        return response;
      },
    });
    const c = await provider.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    for (response of [
      { ok: false },
      { ...profile(), user: { ...profile().user, team_id: 'TTWO' } },
      { ...profile(), user: { ...profile().user, deleted: true } },
      new Error('Slack unavailable'),
    ]) {
      await assert.rejects(provider.requireAdmin(c), /NOT_FOUND_OR_FORBIDDEN/);
      await assert.rejects(
        provider.withAdminCommit(c, async () => {
          throw new Error('Must never authorize');
        }),
        /NOT_FOUND_OR_FORBIDDEN/,
      );
    }
  } finally {
    await s.harness.close();
  }
});
