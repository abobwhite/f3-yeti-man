import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeasonProvider } from '../../../src/modules/entry-ledger/seasons.ts';
import { createConfigurationProvider } from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { fixtureDirectory } from '../../fixtures/f3-directory.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('signed centralized Backblast intake identifies two official AOs, threads summaries and synchronizes without a Save', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const ts = `${Math.floor(Date.now() / 1000) - 86400}.000001`;
  const channel = 'CCENTRAL';
  let instanceId = 30,
    officialAoId = 20;
  const message = {
    ts,
    user: 'UF3',
    bot_id: 'BF3',
    metadata: { event_type: 'backblast' },
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Backblast! Title*\n*DATE*: ${day}\n*AO*: Official AO` },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'edit-backblast',
            value: JSON.stringify({ event_instance_id: 30 }),
          },
        ],
      },
    ],
  };
  let temperature = 20.5;
  let pax = [1, 2];
  const s = await httpSmoke({
    nationMessage: message,
    nationRead(url) {
      if (url.pathname === '/v1/org' && url.searchParams.get('orgTypes[0]') === 'ao')
        return {
          orgs: [20, 21].map((id) => ({
            id,
            parentId: 10,
            name: `AO ${id}`,
            orgType: 'ao',
            isActive: true,
            meta: { slack_channel_id: id === 20 ? 'CAO' : 'COTHER' },
          })),
          total: 2,
        };
      if (url.pathname === '/v1/event')
        return {
          events: [20, 21].map((id) => ({
            id: 100 + id,
            isActive: true,
            isPrivate: false,
            dayOfWeek: 'monday',
            startTime: '0530',
            parents: [{ parentId: id }],
            regions: [{ regionId: 10 }],
            eventTypes: [{ eventCategory: 'first_f' }],
          })),
          totalCount: 2,
        };
      if (url.pathname.startsWith('/v1/slack/user/'))
        return {
          userId: url.pathname.endsWith('/UPAX') ? 1 : url.pathname.endsWith('/UOTHER') ? 2 : null,
        };
      if (url.pathname === `/v1/event-instance/id/${instanceId}`)
        return {
          id: instanceId,
          orgId: officialAoId,
          startDate: day,
          startTime: '0530',
          isActive: true,
          isPrivate: false,
          backblastTs: Number(message.ts),
          org: { id: officialAoId, parentId: 10, name: `AO ${officialAoId}` },
          paxCount: pax.length,
          fngCount: 0,
          meta: {
            weather: {
              status: 'captured',
              source: 'nws',
              temperature_f: temperature,
              observed_at: `${day}T05:30:00Z`,
            },
          },
          slackChannels: { backblast: { channelId: channel, source: 'region_settings' } },
        };
      if (url.pathname === `/v1/attendance/event-instance/${instanceId}`)
        return {
          attendance: pax.map((userId) => ({
            userId,
            eventInstanceId: instanceId,
            isPlanned: false,
            user: { id: userId, f3Name: 'Name is not identity' },
            attendanceTypes: [{ type: userId === 1 ? 'Q' : 'PAX' }],
          })),
        };
    },
  });
  const { db, client } = s.harness.connection;
  try {
    const contexts = createWorkspaceContextProvider(db, client, 'ALOCAL');
    const context = await contexts.resolveWorkspaceContext({
      teamId: 'TLOCAL',
      actorUserId: 'UADMIN',
      appId: 'ALOCAL',
    });
    const f = manualFixture();
    const input = {
      ...f.config,
      aos: f.config.aos,
      automaticBackblastRepliesEnabled: true,
      trustedF3BotUserId: 'UF3',
    };
    const seasons = createSeasonProvider(db, contexts),
      config = createConfigurationProvider(db, contexts, () => new Date(), fixtureDirectory(input));
    config.registerSetupCheck(seasons.rawSeasonReadiness);
    const slack = {
      users: {
        async info({ user }: { user: string }) {
          return {
            ok: true,
            user: {
              id: user,
              team_id: 'TLOCAL',
              deleted: false,
              is_bot: user === 'UF3',
              profile: { bot_id: 'BF3' },
            },
          };
        },
      },
      conversations: {
        async info({ channel }: { channel: string }) {
          return {
            ok: true,
            channel: {
              id: channel,
              name: 'ao-smoke',
              context_team_id: 'TLOCAL',
              is_channel: true,
              is_private: false,
              is_ext_shared: false,
              is_pending_ext_shared: false,
              is_shared: false,
              is_member: true,
            },
          };
        },
        async members() {
          return { ok: true, members: ['UADMIN'] };
        },
      },
    };
    await config.confirmInitialSetup(context, input, slack);
    await seasons.configureSeason(
      context,
      {
        selector: 'test',
        label: 'Test',
        timezone: 'UTC',
        startDate: day,
        endDate: new Date(Date.now() + 86400000).toISOString().slice(0, 10),
      },
      undefined,
      'setup',
      'Setup',
    );
    const body = {
      type: 'event_callback',
      api_app_id: 'ALOCAL',
      team_id: 'TLOCAL',
      event_id: 'EvAUTO',
      event: {
        type: 'message',
        channel,
        ts,
        event_ts: ts,
        user: 'UF3',
        bot_id: 'BF3',
        text: 'not retained',
      },
    };
    assert.equal((await s.event(body)).status, 200);
    assert.equal((await s.event(body)).status, 200);
    await eventually(async () => (await db.collection('entries').countDocuments()) === 1);
    await eventually(() => s.messages.size === 1);
    let entry = await db.collection('entries').findOne({});
    assert.equal(entry?.temperatureF, 21);
    assert.equal(entry?.temperatureSnapshot.temperatureF, 20.5);
    assert.equal(entry?.createdBy, 'UBOT');
    assert.deepEqual(entry?.paxUserIds, ['UOTHER', 'UPAX']);
    assert.equal([...s.messages.values()][0].thread_ts, ts);
    assert.equal([...s.messages.values()][0].channel, channel);
    assert.equal(entry?.workoutReference.aoId, f.aoId);
    assert.match([...s.messages.values()][0].text, /20.5°F · scored as 21°F/);
    assert.equal(await db.collection('entryDrafts').countDocuments(), 0);
    assert.equal(await db.collection('eventInbox').countDocuments(), 1);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 1);
    await db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await s.runtime.automaticIngestion.runOnce();
    assert.equal(await db.collection('entryRevisions').countDocuments(), 1);
    temperature = -0.5;
    pax = [1];
    await db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await s.runtime.automaticIngestion.runOnce();
    entry = await db.collection('entries').findOne({});
    assert.equal(entry?.temperatureF, -1);
    assert.deepEqual(entry?.paxUserIds, ['UPAX']);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 2);
    await eventually(() => [...s.messages.values()][0].text.includes('-0.5°F'));
    assert.equal(s.messages.size, 1);
    assert.equal(await db.collection('entrySources').countDocuments(), 1);
    instanceId = 31;
    officialAoId = 21;
    temperature = 30.5;
    pax = [2];
    message.ts = ts.replace('.000001', '.000002');
    message.blocks[1].elements[0].value = JSON.stringify({ event_instance_id: 31, date: day });
    assert.equal(
      (
        await s.event({
          ...body,
          event_id: 'EvSECOND',
          event: { ...body.event, ts: message.ts, event_ts: message.ts },
        })
      ).status,
      200,
    );
    await eventually(async () => (await db.collection('entries').countDocuments()) === 2);
    await eventually(() => s.messages.size === 2);
    const second = await db
      .collection('entries')
      .findOne({ 'nationReference.eventInstanceId': 31 });
    assert.equal(second?.workoutReference.aoId, f.otherAoId);
    assert.equal(second?.nationReference.backblastRoute.channelId, channel);
    assert.equal(
      [...s.messages.values()].find((m) => m.thread_ts === message.ts)?.channel,
      channel,
    );
  } finally {
    await s.close();
  }
});
