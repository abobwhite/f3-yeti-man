import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('regular members can use the shared manual editor and attach scheduled or unscheduled foreign Backblasts', async () => {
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
  let unscheduledAttendeeId = 1;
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
            {
              id: 501,
              orgId: 88,
              startDate: day,
              startTime: '0530',
              name: 'Scheduled and posted',
            },
            {
              id: 502,
              orgId: 88,
              startDate: day,
              startTime: null,
              name: 'Unscheduled and posted',
            },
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
        return { ...event, id: 502, startTime: null, backblastTs: Number(ts) + 10 };
      if (url.pathname === '/v1/event-instance/id/503')
        return { ...event, id: 503, startTime: '0630', backblastTs: null };
      if (
        url.pathname === '/v1/attendance/event-instance/501' ||
        url.pathname === '/v1/attendance/event-instance/502'
      )
        return {
          attendance: [
            {
              userId: url.pathname.endsWith('/502') ? unscheduledAttendeeId : 1,
              eventInstanceId: Number(url.pathname.split('/').at(-1)),
              isPlanned: false,
              user: {
                id: url.pathname.endsWith('/502') ? unscheduledAttendeeId : 1,
                f3Name: 'Not used as identity',
              },
              attendanceType: 'q',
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
    for (const unscheduled of [false, true]) {
      const priorEntries = Number(unscheduled);
      await s.payload('block_actions', 'UPAX', {
        actions: [{ type: 'button', action_id: 'yeti_add_entry' }],
      });
      const chooser = () => [...s.views.values()].findLast((v) => v.title?.text === 'Add entry');
      await eventually(() => !!chooser());
      const first = chooser();
      assert.ok(first);
      assert.match(JSON.stringify(first), /yeti_add_entry_manual/);
      if (!unscheduled) {
        await s.payload('block_actions', 'UPAX', {
          view: first,
          actions: [{ type: 'button', action_id: 'yeti_add_entry_manual' }],
        });
        await eventually(() =>
          [...s.views.values()].some((v) => v.callback_id === 'yeti_manual_submit'),
        );
        await s.payload('block_actions', 'UPAX', {
          actions: [{ type: 'button', action_id: 'yeti_add_entry' }],
        });
        await eventually(() => !!chooser());
      }
      const chooserViewId = chooser()?.id;
      assert.ok(chooserViewId);
      await s.payload('block_actions', 'UPAX', {
        view: chooser(),
        actions: [{ type: 'button', action_id: 'yeti_add_entry_backblast' }],
      });
      await eventually(() => latest()?.id === chooserViewId);
      let view = current();
      assert.equal(JSON.parse(String(view.private_metadata)).creation, true);
      assert.deepEqual(
        view.blocks.filter((item) => item.type === 'input').map((item) => item.block_id),
        ['nation_region'],
      );
      assert.equal(await db.collection('entries').countDocuments(), priorEntries);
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
      const { options: eventChoices } = await backblasts.json();
      assert.deepEqual(
        eventChoices.map((option: { value: string }) => option.value),
        ['501', 'unscheduled:502'],
      );
      assert.match(eventChoices[0].text.text, /^05:30/);
      const choose = async (index: number) => {
        await s.payload('block_actions', 'UPAX', {
          view,
          actions: [
            {
              type: 'external_select',
              block_id: block,
              action_id: 'yeti_nation_event',
              selected_option: eventChoices[index],
            },
          ],
        });
        await eventually(
          () =>
            JSON.parse(String(latest()?.private_metadata ?? '{}')).eventOption?.value ===
            eventChoices[index].value,
        );
        view = current();
      };
      const timeBlock = 'nation_manual_time_unscheduled:502';
      await choose(1);
      assert.ok(view.blocks.some((item) => item.block_id === timeBlock));
      await choose(0);
      assert.ok(view.blocks.every((item) => item.block_id !== timeBlock));
      assert.equal(view.blocks.at(-1)?.block_id, 'nation_destination');
      if (unscheduled) await choose(1);
      const eventOption = {
        yeti_nation_event: {
          type: 'external_select',
          selected_option: { value: unscheduled ? 'unscheduled:502' : '501' },
        },
      };
      const destinationAction = await s.payload('block_actions', 'UPAX', {
        view,
        actions: [
          {
            type: 'conversations_select',
            block_id: 'nation_destination',
            action_id: 'yeti_nation_destination',
            selected_conversation: 'CDR',
          },
        ],
      });
      assert.equal(destinationAction.status, 200);
      if (unscheduled) {
        const timeAction = await s.payload('block_actions', 'UPAX', {
          view,
          actions: [
            {
              type: 'external_select',
              block_id: timeBlock,
              action_id: 'yeti_nation_manual_time',
              selected_option: { value: '07:15' },
            },
          ],
        });
        assert.equal(timeAction.status, 200);
        assert.equal(await timeAction.text(), '');
        const times = await s.payload('block_suggestion', 'UPAX', {
          action_id: 'yeti_nation_manual_time',
          block_id: timeBlock,
          value: '',
          view,
        });
        const { options: timeChoices } = await times.json();
        assert.equal(timeChoices.length, 96);
        assert.deepEqual(
          timeChoices.slice(28, 32).map((item: { value: string }) => item.value),
          ['07:00', '07:15', '07:30', '07:45'],
        );
        const response = await s.payload('view_submission', 'UPAX', {
          view: { ...view, state: { values: { [block]: eventOption } } },
        });
        assert.match(JSON.stringify(await response.json()), /Enter the workout.s local start time/);
        assert.equal(await db.collection('entries').countDocuments(), priorEntries);
      }
      const searchSubmission = {
        view: {
          ...view,
          state: {
            values: {
              [block]: eventOption,
              [timeBlock]: {
                yeti_nation_manual_time: {
                  type: 'external_select',
                  selected_option: { value: '07:15' },
                },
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
      };
      if (unscheduled) {
        unscheduledAttendeeId = 2;
        await s.payload('view_submission', 'UPAX', searchSubmission);
        await eventually(() =>
          JSON.stringify(latest()?.blocks).includes('No eligible workspace members'),
        );
        assert.equal(current().submit?.text, 'Review workout');
        assert.equal(await db.collection('entries').countDocuments(), priorEntries);
        assert.equal(await db.collection('nationEditOperations').countDocuments(), priorEntries);
        assert.equal(writes, 0);
        unscheduledAttendeeId = 1;
      }
      await s.payload('view_submission', 'UPAX', searchSubmission);
      await eventually(
        () => JSON.parse(String(latest()?.private_metadata ?? '{}')).phase === 'confirm',
      ).catch(() =>
        assert.fail(
          JSON.stringify({ view: latest(), requests: s.f3Requests.map((u) => u.pathname) }),
        ),
      );
      view = current();
      assert.equal(JSON.parse(String(view.private_metadata)).request.target.kind, 'direct');
      assert.equal(await db.collection('entries').countDocuments(), priorEntries);
      await s.payload('view_submission', 'UPAX', { view: { ...view, state: { values: {} } } });
      await eventually(
        async () => (await db.collection('entries').countDocuments()) === priorEntries + 1,
      );
      const stored = await db
        .collection('entries')
        .findOne({ 'nationReference.eventInstanceId': unscheduled ? 502 : 501 });
      assert.equal(stored?.nationReference.regionId, 99);
      assert.equal(stored?.nationReference.eventInstanceId, unscheduled ? 502 : 501);
      assert.equal(stored?.nationReference.localStartTime, unscheduled ? '07:15' : '05:30');
      assert.equal(stored?.nationReference.manualStartTime, unscheduled ? true : undefined);
      assert.equal(stored?.nationReference.source.channelId, 'CFOREIGN');
      assert.deepEqual(stored?.paxUserIds, ['UPAX']);
      assert.equal(stored?.nationReference.destinationChannelId, 'CDR');
      assert.equal(writes, 0);
      assert.equal(await db.collection('entryRevisions').countDocuments(), priorEntries + 1);
      await eventually(() => [...s.messages.values()].some((m) => m.channel === 'CDR'));
      const summary = [...s.messages.values()].find((m) => m.channel === 'CDR');
      assert.equal(summary?.thread_ts, undefined);
    }
  } finally {
    await s.close();
  }
});
