import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import { seasonAdminHomeBlocks } from '../../../src/modules/entry-ledger/season-home.ts';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from '../../../src/modules/workspace-foundation/admin-settings.ts';
import type { ChannelClient } from '../../../src/modules/workspace-foundation/channels.ts';
import { settingsHomeBlocks } from '../../../src/modules/workspace-foundation/settings-home.ts';
import { setupHome } from '../../../src/modules/workspace-foundation/setup-home.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('C2: independently configured regions retain private admin controls, setup gates, precise AO schedules and cancelled edits', async () => {
  const s = await manualDatabase();
  try {
    await provisionAdminSettingsIndexes(s.db);
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UTWO',
      active: true,
      botToken: {},
    });
    const two = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UTWO',
      appId: 'AAPP',
    });
    assert.equal((await s.configuration.getSetupStatus(two)).ready, false);
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    const slack: ChannelClient = {
      users: {
        info: async ({ user }) => ({
          ok: true,
          user: {
            id: user,
            team_id: 'TTWO',
            deleted: false,
            is_bot: false,
            is_app_user: false,
          },
        }),
      },
      conversations: {
        info: async ({ channel }) => ({
          ok: true,
          channel: {
            id: channel,
            name: 'independent-name',
            context_team_id: 'TTWO',
            is_channel: true,
            is_private: false,
            is_member: true,
            is_shared: false,
            is_ext_shared: false,
            is_pending_ext_shared: false,
          },
        }),
        members: async () => ({ ok: true, members: ['UTWO'] }),
      },
    };
    const aoId = crypto.randomUUID();
    const independent = {
      ...s.config,
      regionName: 'Second region',
      f3NationRegionId: 11,
      timezone: 'America/Chicago',
      aos: [
        {
          aoId,
          f3NationAoId: 120,
          name: 'Independent AO',
          channelId: 'CAO',
          active: true,
          schedule: { mon: ['05:31', '06:17'], fri: ['07:03'] },
        },
      ],
      scoringBands: [
        { minF: -40, maxF: 0, points: 7 },
        { minF: 1, maxF: 120, points: 0 },
      ],
      automaticBackblastRepliesEnabled: false,
    };
    s.directory.set(independent);
    await s.configuration.confirmInitialSetup(two, independent, slack);
    const season = await s.seasons.configureSeason(
      two,
      {
        selector: 'custom-winter',
        label: 'Second winter',
        timezone: 'America/Chicago',
        startDate: '2026-11-01',
        endDate: '2026-12-31',
      },
      undefined,
      'two-season',
      'Second region setup',
    );
    assert.equal((await s.configuration.getSetupStatus(two)).ready, true);
    const second = await s.configuration.rawConfiguration(two);
    assert.equal(second?.regionName, 'Second region');
    assert.deepEqual(second?.aos[0].schedule.mon, ['05:31', '06:17']);
    assert.equal(second?.automaticBackblastRepliesEnabled, false);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.timezone, 'UTC');

    const settings = createAdminSettingsProvider(s.db, s.contexts);
    const draft = await settings.open(two);
    await assert.rejects(settings.cancel(s.context, draft._id), /NOT_FOUND_OR_FORBIDDEN/);
    await settings.cancel(two, draft._id);
    assert.deepEqual((await s.db.collection('regions').findOne({ teamId: 'TTWO' }))?.adminUserIds, [
      'UTWO',
    ]);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 0);

    const cancelled = await s.seasons.previewSeasonLock(two, season.seasonId, true);
    await s.seasons.cancelSeasonLock(two, cancelled.previewId);
    assert.equal((await s.seasons.getSeason(two, 'custom-winter'))?.locked, false);
    assert.equal(await s.seasons.getSeason(s.context, 'custom-winter'), null);

    for (const c of [s.context, two]) {
      const status = await s.configuration.getSetupStatus(c);
      const configuration = await s.configuration.rawConfiguration(c);
      assert.ok(configuration);
      const panels = [
        ...settingsHomeBlocks(configuration, (await settings.load(c)).adminUserIds),
        ...seasonAdminHomeBlocks(await s.seasons.listSeasons(c)),
      ];
      const admin = JSON.stringify(setupHome(status, true, undefined, undefined, panels));
      assert.match(admin, /yeti_admins_open/);
      assert.match(admin, /yeti_settings_season/);
      assert.doesNotMatch(
        admin,
        /yeti_setup_open|yeti_setup_resume|yeti_settings_scoring|Competition setup is confirmed|yeti_scoring_open|yeti_scoring_latest|yeti_scoring_status/,
      );
      const member = JSON.stringify(setupHome(status, false));
      assert.doesNotMatch(member, /yeti_admins_open|yeti_settings_season|yeti_settings_scoring/);
    }
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    await assert.rejects(backend.load(s.other), /NOT_FOUND_OR_FORBIDDEN/);
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, timezone: 'UTC', offset: '+00:00' },
        temperatureF: 20,
        reason: 'C2 manual regression',
      },
      0,
      1,
      'c2-manual',
    );
    assert.equal(await s.db.collection('entries').countDocuments({ teamId: 'TTWO' }), 0);
    assert.equal(await s.db.collection('entries').countDocuments({ teamId: 'TONE' }), 1);
    assert.equal((await s.configuration.rawConfiguration(two))?.revision, 1);
  } finally {
    await s.harness.close();
  }
});
