import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed Home Add downrange searches a foreign official event and saves directly without a local Backblast or placeholder', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    end = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const ts = `${Math.floor(Date.now() / 1000) - 86400}.000001`;
  const foreign = {
    id: 99,
    parentId: null,
    name: 'Downrange Region',
    orgType: 'region',
    isActive: true,
    meta: null,
  };
  const ao = {
    id: 88,
    parentId: 99,
    name: 'Downrange AO',
    orgType: 'ao',
    isActive: true,
    meta: { slack_channel_id: 'CFOREIGN' },
  };
  const event = {
    id: 501,
    orgId: 88,
    org: { id: 88, parentId: 99, name: 'Downrange AO' },
    startDate: day,
    startTime: '0530',
    backblastTs: Number(ts),
    isActive: true,
    isPrivate: false,
    paxCount: 1,
    fngCount: 0,
    slackChannels: { backblast: { channelId: 'CFOREIGN' } },
    location: { latitude: 40.7128, longitude: -74.006 },
    meta: {
      weather: {
        status: 'captured',
        source: 'nws',
        temperature_f: 20.5,
        observed_at: `${day}T10:30:00Z`,
      },
    },
  };
  let writes = 0;
  const s = await httpSmoke({
    downrangeChannelId: 'CDR',
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      seasons: [{ selector: 'winter', label: 'Winter', startDate: day, endDate: end }],
    },
    nationRead(url) {
      if (url.pathname.startsWith('/v1/slack/user/'))
        return { userId: url.pathname.endsWith('/UPAX') ? 1 : null };
      if (url.pathname === '/v1/org/id/99') return { org: foreign };
      if (url.pathname === '/v1/org' && url.searchParams.get('orgTypes[0]') === 'region')
        return { orgs: [foreign], total: 1 };
      if (url.pathname === '/v1/org' && url.searchParams.get('parentOrgIds[0]') === '99')
        return { orgs: [ao], total: 1 };
      if (url.pathname === '/v1/event' && url.searchParams.get('regionIds[0]') === '99')
        return {
          events: [
            {
              id: 900,
              isActive: true,
              isPrivate: false,
              dayOfWeek: 'monday',
              startTime: '0530',
              parents: [{ parentId: 88 }],
              regions: [{ regionId: 99 }],
              eventTypes: [{ eventCategory: 'first_f' }],
            },
          ],
          totalCount: 1,
        };
      if (url.pathname === '/v1/event-instance')
        return {
          eventInstances: [
            { id: 501, orgId: 88, startDate: day, startTime: '0530', name: 'Scheduled and posted' },
            { id: 502, orgId: 88, startDate: day, startTime: null, name: 'Unscheduled and posted' },
            {
              id: 503,
              orgId: 88,
              startDate: day,
              startTime: '0630',
              name: 'Scheduled and unposted',
            },
          ],
          totalCount: 3,
        };
      if (url.pathname === '/v1/event-instance/id/501') return { ...event, seriesId: null };
      if (url.pathname === '/v1/event-instance/id/502')
        return { ...event, id: 502, startTime: null };
      if (url.pathname === '/v1/event-instance/id/503')
        return { ...event, id: 503, startTime: '0630', backblastTs: null };
      if (url.pathname === '/v1/attendance/event-instance/501')
        return {
          attendance: [
            {
              userId: 1,
              eventInstanceId: 501,
              isPlanned: false,
              user: { id: 1, f3Name: 'Not used as identity' },
              attendanceTypes: [{ type: 'PAX' }],
            },
          ],
        };
    },
    nationWrite() {
      writes++;
      throw Error('Unexpected upstream write');
    },
  });
  const db = s.harness.connection.db;
  const latest = () =>
    [...s.views.values()].findLast((v) => v.callback_id === 'yeti_nation_editor');
  const current = () => {
    const value = latest();
    assert.ok(value);
    return value;
  };
  try {
    await eventually(
      async () => (await db.collection('regionConfigurations').countDocuments()) === 1,
    );
    await db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { downrangeChannelId: 'CDR' } });
    await s.payload('block_actions', 'UPAX', {
      actions: [{ type: 'button', action_id: 'yeti_downrange_add' }],
    });
    await eventually(() => !!latest());
    let view = current();
    assert.equal(JSON.parse(String(view.private_metadata)).creation, true);
    assert.equal(await db.collection('entries').countDocuments(), 0);
    const suggestions = await s.payload('block_suggestion', 'UPAX', {
      action_id: 'yeti_nation_region',
      value: 'Downrange',
      view,
    });
    assert.equal((await suggestions.json()).options[0].value, '99');
    for (const [action_id, value] of [
      ['yeti_nation_region', '99'],
      ['yeti_nation_ao', '88'],
    ] as const) {
      await s.payload('block_actions', 'UPAX', {
        view,
        actions: [{ type: 'external_select', action_id, selected_option: { value } }],
      });
      await eventually(
        () =>
          JSON.parse(String(latest()?.private_metadata ?? '{}')).generation >
          JSON.parse(String(view.private_metadata)).generation,
      );
      view = current();
    }
    await s.payload('block_actions', 'UPAX', {
      view,
      actions: [{ type: 'datepicker', action_id: 'yeti_nation_date', selected_date: day }],
    });
    await eventually(
      () => JSON.parse(String(latest()?.private_metadata ?? '{}')).localDate === day,
    );
    view = current();
    const meta = JSON.parse(String(view.private_metadata));
    const block = `nation_event_99_88_${day}_${meta.generation}`;
    const backblasts = await s.payload('block_suggestion', 'UPAX', {
      action_id: 'yeti_nation_event',
      block_id: block,
      value: '',
      view,
    });
    assert.deepEqual(
      (await backblasts.json()).options.map((option: { value: string }) => option.value),
      ['501'],
    );
    assert.ok(!s.f3Requests.some((request) => request.pathname === '/v1/event-instance/id/502'));
    await s.payload('view_submission', 'UPAX', {
      view: {
        ...view,
        state: {
          values: {
            [block]: {
              yeti_nation_event: { type: 'external_select', selected_option: { value: '501' } },
            },
            nation_destination: {
              yeti_nation_destination: {
                type: 'conversations_select',
                selected_conversation: 'CDR',
              },
            },
          },
        },
      },
    });
    await eventually(
      () => JSON.parse(String(latest()?.private_metadata ?? '{}')).phase === 'confirm',
    ).catch(() =>
      assert.fail(
        JSON.stringify({ view: latest(), requests: s.f3Requests.map((u) => u.pathname) }),
      ),
    );
    view = current();
    assert.equal(JSON.parse(String(view.private_metadata)).request.target.kind, 'direct');
    assert.equal(await db.collection('entries').countDocuments(), 0);
    await s.payload('view_submission', 'UPAX', { view: { ...view, state: { values: {} } } });
    await eventually(async () => (await db.collection('entries').countDocuments()) === 1);
    const stored = await db.collection('entries').findOne({});
    assert.equal(stored?.nationReference.regionId, 99);
    assert.equal(stored?.nationReference.source.channelId, 'CFOREIGN');
    assert.deepEqual(stored?.paxUserIds, ['UPAX']);
    assert.equal(stored?.nationReference.destinationChannelId, 'CDR');
    assert.equal(writes, 0);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 1);
    await eventually(() => [...s.messages.values()].some((m) => m.channel === 'CDR'));
    const summary = [...s.messages.values()].find((m) => m.channel === 'CDR');
    assert.equal(summary?.thread_ts, undefined);
  } finally {
    await s.close();
  }
});
