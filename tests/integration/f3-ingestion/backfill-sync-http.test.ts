import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('background imports synchronize through the app and later signed Backblasts remain quiet', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const ts = `${Math.floor(Date.now() / 1000) - 86400}.000001`;
  let temperature: number | undefined = 25;
  const message = {
    ts,
    user: 'UF3',
    bot_id: 'BF3',
    metadata: { event_type: 'backblast' },
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Backblast! AO*\n*DATE*: ${day}\n*AO*: Smoke AO` },
      },
      {
        type: 'actions',
        elements: [
          { type: 'button', action_id: 'edit-backblast', value: '{"event_instance_id":30}' },
        ],
      },
    ],
  };
  const s = await httpSmoke({
    nationMessage: message,
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      seasons: [{ selector: 'winter', label: 'Winter', startDate: day, endDate: day }],
      automaticBackblastRepliesEnabled: true,
      trustedF3BotUserId: 'UF3',
    },
    nationRead(url) {
      if (url.pathname.startsWith('/v1/slack/user/'))
        return { userId: url.pathname.endsWith('/UPAX') ? 1 : null };
      if (url.pathname === '/v1/event-instance')
        return {
          eventInstances: [{ id: 30, orgId: 20, startDate: day, startTime: '0530' }],
          totalCount: 1,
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
          paxCount: 1,
          fngCount: 0,
          slackChannels: { backblast: { channelId: 'CAO' } },
          meta:
            temperature === undefined
              ? {}
              : {
                  weather: {
                    status: 'captured',
                    source: 'nws',
                    temperature_f: temperature,
                    observed_at: `${day}T05:30:00Z`,
                  },
                },
        };
      if (url.pathname === '/v1/attendance/event-instance/30')
        return {
          attendance: [
            {
              userId: 1,
              eventInstanceId: 30,
              isPlanned: false,
              user: { id: 1, f3Name: 'Pax' },
              attendanceType: 'q',
            },
          ],
        };
    },
    nationWrite() {
      throw Error('Unexpected upstream write during refresh');
    },
  });
  const { db } = s.harness.connection;
  try {
    await eventually(async () => (await db.collection('seasons').countDocuments()) === 1);
    const season = await db.collection('seasons').findOne();
    assert.ok(season);
    await db.collection('seasonBackfillRuns').insertOne({
      _id: crypto.randomUUID(),
      teamId: 'TLOCAL',
      regionId: season.regionId,
      actorUserId: 'UADMIN',
      id: season.seasonId,
      cutoff: new Date(),
      startDate: day,
      endDate: day,
      cursor: day,
      label: 'Winter',
      timezone: 'UTC',
      phase: 'running',
      availableAt: new Date(),
    });
    await eventually(async () => (await db.collection('entries').countDocuments()) === 1);
    assert.equal((await db.collection('entries').findOne())?.temperatureF, 25);
    assert.equal((await db.collection('nationEntryBindings').findOne())?.quiet, true);
    temperature = 10.5;
    await db
      .collection('nationEntryBindings')
      .updateOne({}, { $set: { nextRefreshAt: new Date(0) } });
    await eventually(async () => (await db.collection('entries').findOne())?.temperatureF === 11);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 2);
    assert.equal(
      (
        await s.event({
          type: 'event_callback',
          api_app_id: 'ALOCAL',
          team_id: 'TLOCAL',
          event_id: 'EvIMPORTED',
          event: { type: 'message', channel: 'CAO', ts, event_ts: ts, user: 'UF3', bot_id: 'BF3' },
        })
      ).status,
      200,
    );
    await eventually(async () => (await db.collection('f3Sources').findOne())?.status === 'synced');
    assert.equal(await db.collection('entryRevisions').countDocuments(), 2);

    temperature = undefined;
    await db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await eventually(
      async () => (await db.collection('f3Sources').findOne())?.code === 'WEATHER_REVIEW',
    );
    assert.equal((await db.collection('entries').findOne())?.temperatureF, 11);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 2);
    assert.equal(await db.collection('captureSourceResults').countDocuments(), 0);
    assert.equal(await db.collection('messageOutbox').countDocuments(), 0);
    assert.equal(s.messages.size, 0);
  } finally {
    await s.close();
  }
});
