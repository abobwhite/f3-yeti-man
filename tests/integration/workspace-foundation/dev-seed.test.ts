import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDevSeed, createDevConfigurationSeed } from '../../../src/dev/configuration-seed.ts';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import { readActiveInstaller } from '../../../src/modules/workspace-foundation/installations.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('local seed waits for the named installation, atomically prepares setup and preserves subsequent edits and history', async () => {
  const s = await manualDatabase(false);
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const seed = buildDevSeed({
      teamId: 'TONE',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: s.config.aos.map((a) => ({ f3NationAoId: a.f3NationAoId, channelId: a.channelId })),
      seasons: [
        { selector: 'test', label: 'Test', startDate: '2026-11-01', endDate: '2026-12-31' },
      ],
    });
    const make = (value = seed, implementation = backend) =>
      createDevConfigurationSeed({
        seed: value,
        directory: s.directory,
        installerFor: (teamId) => readActiveInstaller(s.db, 'AAPP', teamId),
        appId: 'AAPP',
        contexts: s.contexts,
        backend: implementation,
        channels: async () => s.slack,
      });
    assert.equal(
      await make({ ...seed, teamId: 'TUNINSTALLED' }).apply(),
      'waiting-for-installation',
    );
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await readActiveInstaller(s.db, 'AOTHER', 'TONE'), undefined);
    await assert.rejects(
      make(seed, {
        ...backend,
        async save(...args) {
          await backend.save(...args);
          throw new Error('INJECTED_ROLLBACK');
        },
      }).apply(),
      /INJECTED_ROLLBACK/,
    );
    for (const name of [
      'regionConfigurations',
      'seasons',
      'scoringPolicies',
      'configurationRevisions',
      'seasonAudit',
    ])
      assert.equal(await s.db.collection(name).countDocuments({}), 0, name);
    const seeder = make();
    assert.deepEqual(await Promise.all([seeder.apply(), seeder.apply()]), ['seeded', 'seeded']);
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasonAudit').countDocuments({}), 1);
    const input = await backend.load(s.context);
    await s.contexts.withAdminCommit(s.context, (session) =>
      backend.save(
        s.context,
        {
          group: 'integrations',
          configuration: input.configuration as NonNullable<typeof input.configuration>,
          seasons: input.seasons,
          expectedRevision: 1,
          expectedSeasons: input.seasons.map(({ id, version }) => ({ id, version })),
        },
        session,
      ),
    );
    await s.entries.saveEntry(
      s.context,
      {
        reference: {
          ...s.values,
          aoId: input.configuration?.aos[0].aoId,
          timezone: 'UTC',
          offset: '+00:00',
        },
        temperatureF: 20,
        reason: 'Seeded manual test',
      },
      0,
      2,
      'seed-entry',
    );
    const before = await s.db.collection('entries').find({}).toArray();
    assert.equal(await make().apply(), 'preserved-existing');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.regionName, 'Region');
    assert.deepEqual(await s.db.collection('entries').find({}).toArray(), before);
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 1);
    assert.equal(await s.db.collection('installations').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('concurrent seeders cannot overwrite another confirmation and invalid member/channel access leaves setup untouched', async () => {
  const s = await manualDatabase(false);
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const seed = buildDevSeed({
      teamId: 'TONE',
      f3NationRegionId: 10,
      aos: s.config.aos.map((a) => ({ f3NationAoId: a.f3NationAoId, channelId: a.channelId })),
      timezone: 'UTC',
    });
    const make = (value = seed, channels = s.slack) =>
      createDevConfigurationSeed({
        seed: value,
        directory: s.directory,
        installerFor: (teamId) => readActiveInstaller(s.db, 'AAPP', teamId),
        appId: 'AAPP',
        contexts: s.contexts,
        backend,
        channels: async () => channels,
      });
    await assert.rejects(make({ ...seed, adminUserId: 'UOTHER' }).apply(), /FORBIDDEN/);
    const invalidSlack = {
      ...s.slack,
      conversations: { ...s.slack.conversations, info: async () => ({ ok: false }) },
    };
    await assert.rejects(make(seed, invalidSlack).apply());
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    const results = await Promise.all([make().apply(), make().apply()]);
    assert.deepEqual(results.sort(), ['preserved-existing', 'seeded']);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
    assert.deepEqual((await s.db.collection('regions').findOne({ teamId: 'TONE' }))?.adminUserIds, [
      'UADMIN',
    ]);
  } finally {
    await s.harness.close();
  }
});
