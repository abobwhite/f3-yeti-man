import assert from 'node:assert/strict';
import test from 'node:test';
import { revokeWorkspaceInstallation } from '../../../src/modules/workspace-foundation/installations.ts';
import {
  createRegionConnections,
  provisionRegionConnectionIndexes,
} from '../../../src/modules/workspace-foundation/region-connections.ts';
import { createTokenCipher } from '../../../src/modules/workspace-foundation/token-crypto.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('region ownership serializes competing workspaces; credentials are encrypted, context-bound, versioned and never silently shared', async () => {
  const s = await manualDatabase(false);
  try {
    await provisionRegionConnectionIndexes(s.db);
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const other = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const cipher = createTokenCipher(
      JSON.stringify({ current: 'k1', keys: { k1: Buffer.alloc(32, 5).toString('base64') } }),
    );
    const calls: string[] = [];
    const provider = createRegionConnections({
      db: s.db,
      contexts: s.contexts,
      cipher,
      baseUrl: 'https://staging.api.f3nation.com',
      verify: async () => {},
      makeClient: (key) => ({
        get: async () => {
          calls.push(key);
          return {};
        },
        updateEventInstance: async () => ({}),
      }),
    });
    const outcomes = await Promise.allSettled([
      provider.save(s.context, 10, 'first-private-key', 0, 'first'),
      provider.save(other, 10, 'second-private-key', 0, 'second'),
    ]);
    assert.equal(outcomes.filter((r) => r.status === 'fulfilled').length, 1);
    const winner = outcomes[0].status === 'fulfilled' ? s.context : other;
    const loser = winner === s.context ? other : s.context;
    assert.equal(await s.db.collection('nationRegionClaims').countDocuments(), 1);
    assert.equal(await s.db.collection('nationConnections').countDocuments(), 1);
    const stored = await s.db.collection('nationConnections').findOne({ teamId: winner.teamId });
    assert.ok(stored);
    assert.ok(!JSON.stringify(stored).includes('private-key'));
    await assert.rejects(provider.client(loser), /REGIONAL_CONNECTION_REQUIRED/);
    await (await provider.client(winner)).get('/v1/org');
    assert.equal(calls.length, 1);
    await assert.rejects(
      provider.save(winner, 11, 'other-region-key', 1, 'relink'),
      /REGION_RELINK_FORBIDDEN/,
    );
    await assert.rejects(
      provider.save(winner, 10, 'rotation', 0, 'stale'),
      /REGIONAL_CONNECTION_CHANGED/,
    );
    const staleClient = await provider.client(winner);
    await provider.save(winner, 10, 'rotation', 1, 'rotate');
    await provider.save(winner, 10, 'rotation', 1, 'rotate');
    assert.equal((await provider.status(winner))?.version, 2);
    await assert.rejects(
      provider.save(winner, 10, 'different-key', 1, 'rotate'),
      /REGIONAL_CONNECTION_CHANGED/,
    );
    await assert.rejects(staleClient.get('/v1/org'), /REGIONAL_CONNECTION_CHANGED/);
    assert.equal(await s.db.collection('nationConnectionAudit').countDocuments(), 2);
    const raw = await s.db.collection('nationConnections').findOne({ teamId: winner.teamId });
    assert.throws(() => cipher.decrypt(raw?.credential, `nation:other:10`));
    await s.db
      .collection('installations')
      .updateOne({ _id: winner.teamId }, { $set: { updatedAt: new Date(0) } });
    const revocationTime = Math.floor(Date.now() / 1000);
    await revokeWorkspaceInstallation(s.db, 'AAPP', winner.teamId, revocationTime);
    assert.equal(
      (await s.db.collection('nationConnections').findOne({ teamId: winner.teamId }))?.credential,
      undefined,
    );
    assert.equal(await s.db.collection('nationRegionClaims').countDocuments(), 1);
    await s.db
      .collection('nationConnections')
      .updateOne({ teamId: winner.teamId }, { $set: { credential: raw?.credential } });
    await revokeWorkspaceInstallation(s.db, 'AAPP', winner.teamId, revocationTime);
    assert.equal(
      (await s.db.collection('nationConnections').findOne({ teamId: winner.teamId }))?.credential,
      undefined,
    );
    await s.db
      .collection('installations')
      .updateOne(
        { _id: winner.teamId },
        { $set: { active: true, botToken: {}, updatedAt: new Date() } },
      );
    assert.equal((await provider.status(winner))?.connected, false);
    await assert.rejects(
      provider.save(winner, 10, 'rotation', 1, 'rotate'),
      /REGIONAL_CONNECTION_CHANGED/,
    );
    await assert.rejects(provider.client(winner), /REGIONAL_CONNECTION_REQUIRED/);
    await provider.save(winner, 10, 'reinstalled-key', 2, 'reinstall');
    await s.db
      .collection('installations')
      .updateOne({ _id: winner.teamId }, { $set: { updatedAt: new Date(Date.now() + 10000) } });
    await revokeWorkspaceInstallation(
      s.db,
      'AAPP',
      winner.teamId,
      Math.floor(Date.now() / 1000) - 60,
    );
    assert.equal((await provider.status(winner))?.connected, true);
    await s.db
      .collection('installations')
      .updateOne({ _id: winner.teamId }, { $set: { active: false } });
    await assert.rejects(provider.client(winner));
    await assert.rejects(
      provider.save(loser, 10, 'replacement', 0, 'after-uninstall'),
      /REGION_ALREADY_CLAIMED/,
    );
  } finally {
    await s.harness.close();
  }
});
test('existing conflicting official region links block adoption instead of choosing a winner; failed validation saves nothing', async () => {
  const s = await manualDatabase(false);
  try {
    await provisionRegionConnectionIndexes(s.db);
    const cipher = createTokenCipher(
      JSON.stringify({ current: 'k', keys: { k: Buffer.alloc(32, 1).toString('base64') } }),
    );
    const p = createRegionConnections({
      db: s.db,
      contexts: s.contexts,
      cipher,
      baseUrl: 'https://staging.api.f3nation.com',
      verify: async () => {
        throw Error('REGIONAL_KEY_EDITOR_REQUIRED');
      },
    });
    await assert.rejects(p.save(s.context, 10, 'private-key', 0, 'bad'), /EDITOR_REQUIRED/);
    assert.equal(await s.db.collection('nationRegionClaims').countDocuments(), 0);
    await s.db
      .collection('regionConfigurations')
      .insertOne({ teamId: 'TFOREIGN', regionId: crypto.randomUUID(), f3NationRegionId: 10 });
    const valid = createRegionConnections({
      db: s.db,
      contexts: s.contexts,
      cipher,
      baseUrl: 'https://staging.api.f3nation.com',
      verify: async () => {},
    });
    await assert.rejects(
      valid.save(s.context, 10, 'private-key', 0, 'conflict'),
      /REGION_ALREADY_CLAIMED/,
    );
    assert.equal(await s.db.collection('nationConnections').countDocuments(), 0);
  } finally {
    await s.harness.close();
  }
});

test('a failed audit write rolls back the region claim and encrypted key together, and a retry can complete', async () => {
  const s = await manualDatabase(false);
  try {
    await provisionRegionConnectionIndexes(s.db);
    const cipher = createTokenCipher(
      JSON.stringify({ current: 'k', keys: { k: Buffer.alloc(32, 8).toString('base64') } }),
    );
    const provider = createRegionConnections({
      db: s.db,
      contexts: s.contexts,
      cipher,
      baseUrl: 'https://staging.api.f3nation.com',
      verify: async () => {},
    });
    await s.db.command({
      collMod: 'nationConnectionAudit',
      validator: { requiredAuditMarker: { $exists: true } },
      validationLevel: 'strict',
    });
    await assert.rejects(provider.save(s.context, 10, 'private-regional-key', 0, 'audit-retry'));
    assert.equal(await s.db.collection('nationRegionClaims').countDocuments(), 0);
    assert.equal(await s.db.collection('nationConnections').countDocuments(), 0);
    await s.db.command({ collMod: 'nationConnectionAudit', validator: {} });
    await provider.save(s.context, 10, 'private-regional-key', 0, 'audit-retry');
    assert.equal(await s.db.collection('nationRegionClaims').countDocuments(), 1);
    assert.equal(await s.db.collection('nationConnections').countDocuments(), 1);
    assert.equal(await s.db.collection('nationConnectionAudit').countDocuments(), 1);
  } finally {
    await s.harness.close();
  }
});

test('regional catalog caches are isolated by workspace and replaced after credential rotation', async () => {
  const s = await manualDatabase(false);
  try {
    await provisionRegionConnectionIndexes(s.db);
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const other = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const cipher = createTokenCipher(
      JSON.stringify({ current: 'k', keys: { k: Buffer.alloc(32, 3).toString('base64') } }),
    );
    const calls = new Map<string, number>();
    const provider = createRegionConnections({
      db: s.db,
      contexts: s.contexts,
      cipher,
      baseUrl: 'https://staging.api.f3nation.com',
      verify: async () => {},
      makeClient: (key) => ({
        get: async (path, _query, authenticated) => {
          assert.equal(authenticated, true);
          calls.set(key, (calls.get(key) ?? 0) + 1);
          if (path.startsWith('/v1/org/id/'))
            return {
              org: {
                id: 99,
                parentId: null,
                name:
                  key === 'second-key'
                    ? 'Second catalog'
                    : key === 'rotated-key'
                      ? 'Rotated catalog'
                      : 'First catalog',
                orgType: 'region',
                isActive: true,
              },
            };
          if (path === '/v1/org') return { orgs: [], total: 0 };
          return { events: [], totalCount: 0 };
        },
        updateEventInstance: async () => ({}),
      }),
    });
    await provider.save(s.context, 10, 'first-key', 0, 'first');
    await provider.save(other, 11, 'second-key', 0, 'second');
    assert.equal((await (await provider.directory(s.context)).region(99)).name, 'First catalog');
    assert.equal((await (await provider.directory(other)).region(99)).name, 'Second catalog');
    await (await provider.directory(s.context)).region(99);
    assert.equal(calls.get('first-key'), 3);
    assert.equal(calls.get('second-key'), 3);
    await provider.save(s.context, 10, 'rotated-key', 1, 'rotation');
    assert.equal((await (await provider.directory(s.context)).region(99)).name, 'Rotated catalog');
    assert.equal(calls.get('rotated-key'), 3);
    assert.equal(calls.get('second-key'), 3);
  } finally {
    await s.harness.close();
  }
});
