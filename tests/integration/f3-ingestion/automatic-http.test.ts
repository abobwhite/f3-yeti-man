import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeasonProvider } from '../../../src/modules/entry-ledger/seasons.ts';
import { createConfigurationProvider } from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { fixtureDirectory } from '../../fixtures/f3-directory.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('signed durable Slack intake automatically creates, threads and synchronizes exact official facts without a thread Save', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const ts = `${Math.floor(Date.now() / 1000) - 86400}.000001`;
  const message = {
    ts,
    user: 'UF3',
    bot_id: 'BF3',
    blocks: [
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'edit-backblast',
            value: JSON.stringify({ event_instance_id: 30, date: day }),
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
      if (url.pathname.startsWith('/v1/slack/user/'))
        return {
          userId: url.pathname.endsWith('/UPAX') ? 1 : url.pathname.endsWith('/UOTHER') ? 2 : null,
        };
      if (url.pathname === '/v1/event-instance/id/30')
        return {
          id: 30,
          orgId: 20,
          startDate: day,
          startTime: '0530',
          isActive: true,
          isPrivate: false,
          backblastTs: Number(ts),
          org: { id: 20, parentId: 10, name: 'Smoke AO' },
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
          slackChannels: { backblast: { channelId: 'CAO' } },
        };
      if (url.pathname === '/v1/attendance/event-instance/30')
        return {
          attendance: pax.map((userId) => ({
            userId,
            eventInstanceId: 30,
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
      aos: [{ ...f.config.aos[0], name: 'Smoke AO' }],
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
              bot_id: 'BF3',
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
        channel: 'CAO',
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
  } finally {
    await s.close();
  }
});
