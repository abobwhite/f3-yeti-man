import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import type { SetupInput } from '../../../src/modules/workspace-foundation/configuration.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('downrange replacement and explicit clear are audited group-local changes preserving entries, seasons and stale-write fences', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const save = async (
      configuration: SetupInput,
      revision: number,
      group: 'integrations' | 'region' = 'integrations',
    ) => {
      const snapshot = await admin.load(s.context);
      const prepared = await admin.prepare(s.context, configuration, s.slack);
      await s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(
          s.context,
          {
            group,
            configuration: prepared,
            expectedRevision: revision,
            expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
            seasons: snapshot.seasons,
          },
          session,
        ),
      );
    };
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, timezone: 'UTC', offset: '+00:00' },
        temperatureF: 20,
        reason: 'Retain facts during settings edits',
      },
      0,
      1,
      'history',
    );
    const entries = await s.db.collection('entries').find({}).toArray();
    const revisions = await s.db.collection('entryRevisions').find({}).toArray();
    const seasons = await s.db.collection('seasons').find({}).toArray();
    const policies = await s.db.collection('scoringPolicies').find({}).toArray();
    await save({ ...s.config, downrangeChannelId: 'CDOWN' }, 1);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.downrangeChannelId, 'CDOWN');
    await assert.rejects(
      save({ ...s.config, downrangeChannelId: 'CSTALE' }, 1),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    await save({ ...s.config, downrangeChannelId: 'CREPLACED' }, 2);
    await save({ ...s.config, downrangeChannelId: null }, 3);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.downrangeChannelId, null);
    // Cached Integrations payloads and other groups must not erase/re-enable a saved clear.
    await save(s.config, 4);
    await save({ ...s.config, downrangeChannelId: 'CIGNORED' }, 5, 'region');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.downrangeChannelId, null);
    const audit = await s.db
      .collection('configurationRevisions')
      .find({})
      .sort({ revision: 1 })
      .toArray();
    assert.equal(audit.length, 6);
    assert.equal(audit[1].before.downrangeChannelId, undefined);
    assert.equal(audit[1].after.downrangeChannelId, 'CDOWN');
    assert.equal(audit[2].before.downrangeChannelId, 'CDOWN');
    assert.equal(audit[2].after.downrangeChannelId, 'CREPLACED');
    assert.equal(audit[3].after.downrangeChannelId, null);
    await assert.rejects(
      admin.prepare(s.other, { ...s.config, downrangeChannelId: 'COTHERDOWN' }, s.slack),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    await assert.rejects(admin.load({ ...s.context, teamId: 'TFOREIGN' }), /foundation-validated/);
    assert.deepEqual(await s.db.collection('entries').find({}).toArray(), entries);
    assert.deepEqual(await s.db.collection('entryRevisions').find({}).toArray(), revisions);
    assert.deepEqual(await s.db.collection('seasons').find({}).toArray(), seasons);
    assert.deepEqual(await s.db.collection('scoringPolicies').find({}).toArray(), policies);
  } finally {
    await s.harness.close();
  }
});

test('selected downrange channels require verified local public app and actor access; an empty setting requires no channel', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    for (const changes of [
      { context_team_id: 'TFOREIGN' },
      { is_private: true },
      { is_shared: true },
      { is_member: false },
      { is_archived: true },
    ]) {
      const slack = {
        ...s.slack,
        conversations: {
          ...s.slack.conversations,
          info: async ({ channel }: { channel: string }) => {
            const result = await s.slack.conversations.info({ channel });
            return channel === 'CDOWN'
              ? { ...result, channel: { ...result.channel, ...changes } }
              : result;
          },
        },
      };
      await assert.rejects(
        admin.prepare(s.context, { ...s.config, downrangeChannelId: 'CDOWN' }, slack),
        /CONFIGURATION_CHANNEL_ISSUES/,
      );
    }
    const notMember = {
      ...s.slack,
      conversations: {
        ...s.slack.conversations,
        members: async ({ channel }: { channel: string }) => ({
          ok: true,
          members: channel === 'CDOWN' ? [] : ['UADMIN'],
        }),
      },
    };
    await assert.rejects(
      admin.prepare(s.context, { ...s.config, downrangeChannelId: 'CDOWN' }, notMember),
      /CONFIGURATION_CHANNEL_ISSUES/,
    );
    assert.equal(
      (await admin.prepare(s.context, { ...s.config, downrangeChannelId: null }, notMember))
        .downrangeChannelId,
      null,
    );
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.downrangeChannelId,
      undefined,
    );
  } finally {
    await s.harness.close();
  }
});
