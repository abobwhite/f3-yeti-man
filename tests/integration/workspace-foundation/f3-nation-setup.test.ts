import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelClient } from '../../../src/modules/workspace-foundation/channels.ts';
import {
  createConfigurationProvider,
  provisionConfigurationIndexes,
} from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWizardRepository } from '../../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import { createWizardService } from '../../../src/modules/workspace-foundation/configuration-wizard/service.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import type {
  F3Catalog,
  F3Directory,
} from '../../../src/modules/workspace-foundation/f3-nation/directory.ts';
import { openIntegrationDatabase } from '../database-harness.ts';

function slack(teamId: string): ChannelClient {
  return {
    users: {
      info: async ({ user }) => ({
        ok: true,
        user: { id: user, team_id: teamId, deleted: false, is_bot: false },
      }),
    },
    conversations: {
      info: async ({ channel }) => ({
        ok: true,
        channel: {
          id: channel,
          name: 'verified-channel',
          context_team_id: channel === 'CFOREIGN' ? 'TFOREIGN' : teamId,
          is_channel: true,
          is_private: channel === 'CPRIVATE',
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_shared: false,
          is_org_shared: false,
          is_member: channel !== 'CUNINVITED',
          is_archived: false,
        },
      }),
      members: async () => ({ ok: true, members: ['UADMIN'] }),
    },
  };
}
test('linked configuration persists references, queries current catalog, retains audits and enforces tenant/version/channel/setup gates', async () => {
  const harness = await openIntegrationDatabase();
  try {
    const { db, client } = harness.connection;
    await provisionConfigurationIndexes(db);
    for (const teamId of ['TONE', 'TTWO'])
      await db.collection('installations').insertOne({
        _id: teamId,
        teamId,
        appId: 'AAPP',
        installerUserId: 'UADMIN',
        active: true,
        botToken: {},
      });
    const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
    let offline = false;
    const catalogs = new Map<number, F3Catalog>(
      [10, 11].map((id) => [
        id,
        {
          id,
          name: `Region ${id}`,
          aos: [
            { id: id * 10, name: `AO ${id}`, schedule: { mon: ['05:30'] } },
            { id: id * 10 + 1, name: `Unscheduled ${id}`, schedule: {} },
          ],
        },
      ]),
    );
    const directory: F3Directory = {
      async searchRegions() {
        return [...catalogs.values()].map(({ id, name }) => ({ id, name }));
      },
      async region(id) {
        if (offline) throw new Error('F3_API_UNAVAILABLE');
        const value = catalogs.get(id);
        assert.ok(value);
        return structuredClone(value);
      },
    };
    const config = createConfigurationProvider(db, contexts, () => new Date(), directory);
    config.registerSetupCheck(async () => true);
    config.registerHistoryCheck(async () => false);
    const one = await contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const two = await contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const catalogFor = (id: number) => {
      const c = catalogs.get(id);
      assert.ok(c);
      return c;
    };
    const inputs = [10, 11].map((id) => ({
      ...config.getSuggestedSetup(),
      f3NationRegionId: id,
      regionName: `Region ${id}`,
      automaticBackblastRepliesEnabled: false,
      aos: catalogFor(id).aos.map((a, i) => ({
        aoId: crypto.randomUUID(),
        f3NationAoId: a.id,
        name: a.name,
        schedule: a.schedule,
        channelId: i ? 'COTHER' : 'CAO',
        active: true,
      })),
    }));
    await assert.rejects(
      config.confirmInitialSetup(
        one,
        { ...inputs[0], aos: inputs[0].aos.slice(0, 1) },
        slack('TONE'),
      ),
      /F3_AO_MAPPING_REQUIRED/,
    );
    for (const channelId of ['CPRIVATE', 'CFOREIGN', 'CUNINVITED'])
      await assert.rejects(
        config.prepareConfiguration(
          one,
          { ...inputs[0], aos: inputs[0].aos.map((a, i) => (i ? a : { ...a, channelId })) },
          slack('TONE'),
        ),
      );
    const first = await config.confirmInitialSetup(one, inputs[0], slack('TONE'));
    await config.confirmInitialSetup(two, inputs[1], slack('TTWO'));
    const stored = await db.collection('regionConfigurations').findOne({ teamId: 'TONE' });
    assert.ok(stored);
    assert.equal('regionName' in stored, false);
    assert.equal('schedule' in stored.aos[0], false);
    assert.equal('name' in stored.aos[0], false);
    assert.equal(stored.aos[0].f3NationAoId, 100);
    assert.equal((await config.assertConfigured(one)).aos[0].name, 'AO 10');
    assert.equal((await config.assertConfigured(two)).aos[0].name, 'AO 11');
    await assert.rejects(
      contexts.withAdminCommit(one, (s) => config.persistConfiguration(one, inputs[0], 0, s)),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    await assert.rejects(
      contexts.withAdminCommit(one, (s) => config.persistConfiguration(one, inputs[1], 1, s)),
      /F3_REGION_HISTORY_READ_ONLY/,
    );
    const catalog = catalogFor(10);
    catalog.aos[0].name = 'Renamed upstream';
    catalog.aos[0].schedule = { tue: ['06:15'] };
    const current = await config.rawConfiguration(one);
    assert.equal(current?.aos[0].name, 'Renamed upstream');
    assert.deepEqual(current?.aos[0].schedule, { tue: ['06:15'] });
    assert.equal(current?.revision, first.revision);
    const audit = await db.collection('configurationRevisions').findOne({ teamId: 'TONE' });
    assert.equal(audit?.after.aos[0].name, 'AO 10');
    assert.deepEqual(audit?.after.aos[0].schedule, { mon: ['05:30'] });
    catalog.aos.push({ id: 102, name: 'New AO', schedule: {} });
    assert.match(
      (await config.getSetupStatus(one)).missingSettings.join(' '),
      /all F3 Nation App AOs/,
    );
    await assert.rejects(config.assertConfigured(one), /SETUP_REQUIRED/);
    assert.equal((await config.getSetupStatus(two)).ready, true);
    catalog.aos.splice(0, 1);
    assert.equal((await config.rawConfiguration(one))?.aos[0].active, false);
    offline = true;
    assert.equal((await config.getSetupStatus(one)).ready, false);
    await assert.rejects(config.rawConfiguration(one), /F3_API_UNAVAILABLE/);
    assert.equal(
      await db.collection('configurationRevisions').countDocuments({ teamId: 'TONE' }),
      1,
    );
  } finally {
    await harness.close();
  }
});

test('directory wizard suggestions are actor/view/version bound and selection loads all AOs without saving on navigation', async () => {
  const harness = await openIntegrationDatabase();
  try {
    const { db, client } = harness.connection;
    await db.collection('installations').insertOne({
      _id: 'TONE',
      teamId: 'TONE',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
    const c = await contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const other = await contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    const configuration = createConfigurationProvider(db, contexts);
    const directory: F3Directory = {
      searchRegions: async () => [{ id: 10, name: 'Official' }],
      region: async (id) => ({ id, name: 'Official', aos: [{ id: 20, name: 'AO', schedule: {} }] }),
    };
    const service = createWizardService({
      contexts,
      drafts: createWizardRepository(db),
      directory,
      suggested: configuration.getSuggestedSetup,
      backend: {
        load: async () => ({ configuration: undefined, seasons: [], scoringReadOnly: false }),
        prepare: async () => {
          throw new Error('Must not save');
        },
        save: async () => {
          throw new Error('Must not save');
        },
      },
      enqueue: async () => {
        throw new Error('Must not queue');
      },
    });
    const opened = await service.open(c);
    assert.equal(opened.content.f3NationRegionId, undefined);
    const d = await service.attach(c, opened._id, 'VONE');
    assert.equal((await service.regionSuggestions(c, d._id, d.version, 'VONE', 'Off'))[0].id, 10);
    await assert.rejects(
      service.regionSuggestions(c, d._id, d.version, 'VOTHER', 'Off'),
      /DRAFT_VIEW_CONFLICT/,
    );
    await assert.rejects(
      service.regionSuggestions(c, d._id, d.version + 1, 'VONE', 'Off'),
      /DRAFT_VERSION_CONFLICT/,
    );
    await assert.rejects(
      service.regionSuggestions(other, d._id, d.version, 'VONE', 'Off'),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    await assert.rejects(service.change(c, d._id, d.version, {}, 'next'), /F3_REGION_REQUIRED/);
    const selected = await service.change(
      c,
      d._id,
      d.version,
      { f3_region: { wizard_field_region: { selected_option: { value: '10' } } } },
      'next',
    );
    assert.equal(selected.route.step, 'aos');
    assert.equal(selected.content.aos[0].f3NationAoId, 20);
    assert.equal(selected.content.aos[0].channelId, '');
    await service.cancel(c, selected._id, selected.version, 'VONE');
    assert.equal(await db.collection('regionConfigurations').countDocuments(), 0);
  } finally {
    await harness.close();
  }
});
