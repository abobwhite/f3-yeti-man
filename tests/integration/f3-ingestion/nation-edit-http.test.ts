import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { z } from 'zod';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed missing-weather edit previews and cancels without saving, writes F3 Nation App first, confirms scoring and links a manual entry through official search', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const ts = `${Math.floor(Date.now() / 1000) - 86400}.000001`,
    channel = 'CCENTRAL';
  const message = {
    ts,
    bot_id: 'BF3',
    metadata: { event_type: 'backblast' },
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Backblast! Smoke AO*\n*DATE*: ${day}\n*AO*: Smoke AO` },
      },
      {
        type: 'actions',
        elements: [
          { type: 'button', action_id: 'edit-backblast', value: '{"event_instance_id":30}' },
        ],
      },
    ],
  };
  let writes = 0,
    blockReads = false,
    denyWrite = false,
    releaseReads: (() => void) | undefined;
  let barrier = new Promise<void>((resolve) => {
    releaseReads = resolve;
  });
  let meta: Record<string, unknown> = { custom: { nested: ['preserve', 2] } };
  const detail = (id: number) => ({
    id,
    orgId: 20,
    startDate: day,
    startTime: id === 30 ? '0530' : '0630',
    isActive: true,
    isPrivate: false,
    backblastTs: Number(ts),
    org: { id: 20, parentId: 10, name: 'Smoke AO' },
    paxCount: 1,
    fngCount: 0,
    slackChannels: { backblast: { channelId: channel } },
    meta:
      id === 30
        ? structuredClone(meta)
        : {
            weather: {
              status: 'captured',
              source: 'nws',
              temperature_f: 10.5,
              observed_at: `${day}T06:30:00Z`,
            },
          },
  });
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      automaticBackblastRepliesEnabled: true,
      trustedF3BotUserId: 'UF3',
      seasons: [{ selector: 'test', label: 'Test', startDate: day, endDate: tomorrow }],
    },
    nationMessage: message,
    async nationRead(url) {
      if (url.pathname.startsWith('/v1/slack/user/'))
        return {
          userId: url.pathname.endsWith('/UADMIN') ? 7 : url.pathname.endsWith('/UPAX') ? 1 : 2,
        };
      if (url.pathname === '/v1/user/id/7') return { user: { id: 7, roles: [] } };
      if (url.pathname.startsWith('/v1/event-instance/id/')) {
        if (blockReads) await barrier;
        return detail(Number(url.pathname.split('/').at(-1)));
      }
      if (url.pathname.startsWith('/v1/attendance/event-instance/'))
        return {
          attendance: [
            {
              userId: 1,
              eventInstanceId: Number(url.pathname.split('/').at(-1)),
              isPlanned: false,
              user: { id: 1, f3Name: 'Not an identity key' },
              attendanceTypes: [{ type: 'Q' }],
            },
          ],
        };
      if (url.pathname === '/v1/event-instance')
        return { eventInstances: [detail(31)], totalCount: 1 };
    },
    nationWrite(raw) {
      if (denyWrite) return Response.json({ error: 'not authorized' }, { status: 403 });
      const body = z
        .object({
          id: z.literal(30),
          orgId: z.literal(20),
          startDate: z.literal(day),
          meta: z.record(z.string(), z.unknown()),
        })
        .parse(raw);
      assert.deepEqual(body.meta.custom, { nested: ['preserve', 2] });
      meta = structuredClone(body.meta);
      writes++;
      return detail(30);
    },
  });
  const db = s.harness.connection.db;
  const latestEditor = () =>
    [...s.views.values()].findLast((v) => v.callback_id === 'yeti_nation_editor');
  const buttons = (m: { blocks: unknown[] }) =>
    m.blocks.flatMap(
      (b) =>
        z
          .object({
            elements: z.array(z.object({ action_id: z.string(), value: z.string().optional() })),
          })
          .safeParse(b).data?.elements ?? [],
    );
  try {
    await eventually(
      async () => (await db.collection('regionConfigurations').countDocuments()) === 1,
    );
    assert.equal(
      (
        await s.event({
          type: 'event_callback',
          api_app_id: 'ALOCAL',
          team_id: 'TLOCAL',
          event_id: 'EvMISSING',
          event: {
            type: 'message',
            subtype: 'bot_message',
            channel,
            ts,
            event_ts: ts,
            bot_id: 'BF3',
          },
        })
      ).status,
      200,
    );
    await eventually(() =>
      [...s.messages.values()].some((m) =>
        buttons(m).some((b) => b.action_id === 'yeti_nation_temperature'),
      ),
    );
    const notice = [...s.messages.values()].find((m) =>
      buttons(m).some((b) => b.action_id === 'yeti_nation_temperature'),
    );
    assert.ok(notice);
    const add = buttons(notice).find((b) => b.action_id === 'yeti_nation_temperature');
    assert.ok(add?.value);
    const open = async () => {
      const before = latestEditor()?.id;
      const response = await s.payload('block_actions', 'UADMIN', {
        container: { type: 'message', channel_id: channel, message_ts: notice.ts },
        channel: { id: channel },
        actions: [{ type: 'button', action_id: add.action_id, value: add.value }],
      });
      await eventually(
        () =>
          latestEditor()?.id !== before &&
          JSON.parse(String(latestEditor()?.private_metadata ?? '{}')).phase === 'temperature',
      );
      return response;
    };
    await open();
    let editor = latestEditor();
    assert.ok(editor);
    assert.equal(JSON.parse(String(editor.private_metadata)).phase, 'temperature');
    await s.payload('view_closed', 'UADMIN', { view: editor });
    assert.equal(writes, 0);
    assert.equal(await db.collection('nationEditOperations').countDocuments(), 0);
    await open();
    editor = latestEditor();
    assert.ok(editor);
    const id = String(editor.id);
    blockReads = true;
    const response = await Promise.race([
      s.payload('view_submission', 'UADMIN', {
        view: {
          ...editor,
          state: {
            values: { nation_temperature: { value: { type: 'plain_text_input', value: '20.5' } } },
          },
        },
      }),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error('Preview acknowledgement waited for F3 Nation App')),
          2000,
        ),
      ),
    ]);
    const loading = await response.json();
    assert.equal(loading.response_action, 'update');
    assert.match(JSON.stringify(loading.view), /Reading/);
    blockReads = false;
    releaseReads?.();
    await eventually(
      () => JSON.parse(String(s.views.get(id)?.private_metadata ?? '{}')).phase === 'confirm',
    );
    editor = s.views.get(id);
    assert.ok(editor);
    assert.match(JSON.stringify(editor), /scored as 21/);
    await s.payload('view_closed', 'UADMIN', { view: editor });
    assert.equal(writes, 0);
    assert.equal(await db.collection('nationEditOperations').countDocuments(), 0);
    await open();
    editor = latestEditor();
    assert.ok(editor);
    const saveViewId = String(editor.id);
    await s.payload('view_submission', 'UADMIN', {
      view: {
        ...editor,
        state: {
          values: { nation_temperature: { value: { type: 'plain_text_input', value: '20.5' } } },
        },
      },
    });
    await eventually(
      () =>
        JSON.parse(String(s.views.get(saveViewId)?.private_metadata ?? '{}')).phase === 'confirm',
    );
    editor = s.views.get(saveViewId);
    assert.ok(editor);
    denyWrite = true;
    const submitted = await s.payload('view_submission', 'UADMIN', {
      view: { ...editor, state: { values: {} } },
    });
    const denied = await submitted.json();
    assert.equal(denied.response_action, 'update');
    assert.equal(denied.view.submit.text, 'Try save again');
    assert.match(JSON.stringify(denied.view), /F3 Nation App denied.*API key/);
    assert.doesNotMatch(JSON.stringify(denied.view), /Check result|editor permission/);
    assert.equal(writes, 0);
    assert.equal(await db.collection('entries').countDocuments(), 0);
    const retryView = { ...denied.view, id: saveViewId, hash: 'retry-hash' };
    s.views.set(saveViewId, retryView);
    denyWrite = false;
    const retried = await s.payload('view_submission', 'UADMIN', {
      view: { ...retryView, state: { values: {} } },
    });
    const retryAck = await retried.json();
    assert.equal(retryAck.response_action, 'clear', 'fast successful retry closes the modal');
    const accepted = await db.collection('nationEditOperations').findOne({ status: 'succeeded' });
    assert.ok(accepted);
    const operationId = accepted.operationId;
    await eventually(async () => (await db.collection('entries').countDocuments()) === 1);
    await eventually(() =>
      [...s.messages.values()].some((m) => m.text.includes('*Yeti Man Entry*')),
    );
    assert.equal(writes, 1);
    assert.equal((await db.collection('entries').findOne({}))?.temperatureF, 21);
    assert.equal(
      (await db.collection('entries').findOne({}))?.temperatureSnapshot.temperatureF,
      20.5,
    );
    assert.equal(await db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(
      [...s.messages.values()].find((m) => m.text.includes('*Yeti Man Entry*'))?.thread_ts,
      ts,
    );
    const beforeResume = latestEditor()?.id;
    await s.command('UADMIN', channel, 'nation');
    await eventually(
      () =>
        latestEditor()?.id !== beforeResume &&
        JSON.parse(String(latestEditor()?.private_metadata ?? '{}')).phase === 'result',
    );
    assert.equal(JSON.parse(String(latestEditor()?.private_metadata)).operationId, operationId);
    assert.equal(writes, 1);

    const nativeSummary = [...s.messages.values()].find((m) => m.text.includes('*Yeti Man Entry*'));
    assert.ok(nativeSummary);
    const nativeEntry = await db.collection('entries').findOne({});
    assert.ok(nativeEntry);
    async function editExisting(value: string, slow = false) {
      const before = latestEditor()?.id;
      await s.payload('block_actions', 'UADMIN', {
        container: {
          type: 'message',
          channel_id: nativeSummary.channel,
          message_ts: nativeSummary.ts,
        },
        actions: [{ type: 'button', action_id: 'yeti_nation_link', value: nativeEntry.entryId }],
      });
      await eventually(
        () =>
          latestEditor()?.id !== before &&
          JSON.parse(String(latestEditor()?.private_metadata ?? '{}')).phase === 'temperature',
      );
      const current = latestEditor();
      assert.ok(current);
      assert.match(JSON.stringify(current), /initial_value/);
      const currentId = String(current.id);
      await s.payload('view_submission', 'UADMIN', {
        view: {
          ...current,
          state: { values: { nation_temperature: { value: { type: 'plain_text_input', value } } } },
        },
      });
      await eventually(
        () =>
          JSON.parse(String(s.views.get(currentId)?.private_metadata ?? '{}')).phase === 'confirm',
      );
      const preview = s.views.get(currentId);
      assert.ok(preview);
      if (slow) {
        blockReads = true;
        barrier = new Promise<void>((resolve) => {
          releaseReads = resolve;
        });
      }
      const response = await s.payload('view_submission', 'UADMIN', {
        view: { ...preview, state: { values: {} } },
      });
      const ack = await response.json();
      const op = JSON.parse(String(preview.private_metadata)).request.operationId;
      if (slow) {
        assert.equal(ack.response_action, 'update');
        assert.doesNotMatch(JSON.stringify(ack.view), /Check result/);
        s.views.set(currentId, { ...ack.view, id: currentId, hash: 'saving-hash' });
        blockReads = false;
        releaseReads?.();
        await eventually(() => s.views.get(currentId)?.close?.text === 'Done');
      } else assert.equal(ack.response_action, 'clear');
      await eventually(
        async () =>
          (await db.collection('nationEditOperations').findOne({ _id: op }))?.status ===
          'succeeded',
      );
    }
    await editExisting('20.5');
    assert.equal(writes, 1);
    assert.equal(await db.collection('entryRevisions').countDocuments(), 1);
    await editExisting('-0.5', true);
    assert.equal(writes, 2);
    await eventually(() =>
      [...s.messages.values()].some((m) => m.text.includes('-0.5°F · scored as -1°F')),
    );
    assert.equal(await db.collection('entryRevisions').countDocuments(), 2);
    assert.equal(
      (await db.collection('entryRevisions').findOne({ entryId: nativeEntry.entryId, version: 2 }))
        ?.before.temperatureSnapshot.temperatureF,
      20.5,
    );

    // Bootstrap another ordinary manual entry; signed UI owns the search/impact/adoption actions.
    const contexts = createWorkspaceContextProvider(db, s.harness.connection.client, 'ALOCAL'),
      context = await contexts.resolveWorkspaceContext({
        teamId: 'TLOCAL',
        actorUserId: 'UADMIN',
        appId: 'ALOCAL',
      });
    const config = await db.collection('regionConfigurations').findOne({});
    assert.ok(config);
    const manual = await s.runtime.entries.saveEntry(
      context,
      {
        reference: {
          aoId: config.aos[0].aoId,
          localDate: day,
          localStartTime: '06:30',
          timezone: 'UTC',
          paxUserIds: ['UPAX'],
        },
        temperatureF: 5,
        reason: 'Synthetic manual entry to link',
      },
      0,
      config.revision,
      randomUUID(),
    );
    await eventually(() => [...s.messages.values()].some((m) => m.text.includes(manual.entryId)));
    const manualMessage = [...s.messages.values()].find((m) => m.text.includes(manual.entryId));
    assert.ok(manualMessage);
    assert.equal(
      (
        await s.payload('block_actions', 'UADMIN', {
          container: {
            type: 'message',
            channel_id: manualMessage.channel,
            message_ts: manualMessage.ts,
          },
          actions: [{ type: 'button', action_id: 'yeti_nation_link', value: manual.entryId }],
        })
      ).status,
      200,
    );
    await eventually(
      () => JSON.parse(String(latestEditor()?.private_metadata ?? '{}')).phase === 'search',
    );
    let search = latestEditor();
    assert.ok(search);
    assert.equal(JSON.parse(String(search.private_metadata)).phase, 'search');
    for (const action_id of ['yeti_nation_region', 'yeti_nation_ao', 'yeti_nation_event']) {
      const options = await s.payload('block_suggestion', 'UADMIN', {
        action_id,
        value: '',
        view: search,
      });
      assert.equal(options.status, 200);
      assert.ok((await options.json()).options.length > 0, action_id);
    }
    await s.payload('block_actions', 'UADMIN', {
      view: search,
      actions: [
        {
          type: 'external_select',
          action_id: 'yeti_nation_region',
          selected_option: { value: '10' },
        },
      ],
    });
    await eventually(
      () =>
        JSON.parse(String(s.views.get(String(search?.id))?.private_metadata ?? '{}')).generation >=
        1,
    );
    search = s.views.get(String(search.id));
    assert.ok(search);
    assert.equal(JSON.parse(String(search.private_metadata)).aoId, undefined);
    await s.payload('block_actions', 'UADMIN', {
      view: search,
      actions: [
        { type: 'external_select', action_id: 'yeti_nation_ao', selected_option: { value: '20' } },
      ],
    });
    await eventually(
      () =>
        JSON.parse(String(s.views.get(String(search?.id))?.private_metadata ?? '{}')).generation >=
        2,
    );
    search = s.views.get(String(search.id));
    assert.ok(search);
    await s.payload('block_actions', 'UADMIN', {
      view: search,
      actions: [{ type: 'datepicker', action_id: 'yeti_nation_date', selected_date: day }],
    });
    await eventually(
      () =>
        JSON.parse(String(s.views.get(String(search?.id))?.private_metadata ?? '{}')).generation >=
        3,
    );
    search = s.views.get(String(search.id));
    assert.ok(search);
    const searchId = String(search.id),
      eventBlock = `nation_event_10_20_${day}_${JSON.parse(String(search.private_metadata)).generation}`;
    await s.payload('view_submission', 'UADMIN', {
      view: {
        ...search,
        state: {
          values: {
            [eventBlock]: {
              yeti_nation_event: { type: 'external_select', selected_option: { value: '31' } },
            },
          },
        },
      },
    });
    await eventually(
      () => JSON.parse(String(s.views.get(searchId)?.private_metadata ?? '{}')).phase === 'confirm',
    );
    const confirm = s.views.get(searchId);
    assert.ok(confirm);
    assert.match(JSON.stringify(confirm), /Previously saved/);
    const linked = await s.payload('view_submission', 'UADMIN', {
      view: { ...confirm, state: { values: {} } },
    });
    const linkedAck = await linked.json(),
      linkedOperation = JSON.parse(String(confirm.private_metadata)).request.operationId;
    assert.equal(linkedAck.response_action, 'clear');
    await eventually(
      async () =>
        (await db.collection('nationEditOperations').findOne({ _id: linkedOperation }))?.status ===
        'succeeded',
    );
    assert.equal(writes, 2);
    const entry = await db.collection('entries').findOne({ entryId: manual.entryId });
    assert.equal(entry?.nationReference.eventInstanceId, 31);
    assert.equal(entry?.temperatureF, 11);
    assert.equal(
      (await db.collection('entryRevisions').findOne({ entryId: manual.entryId, version: 2 }))
        ?.before.temperatureF,
      5,
    );
    assert.equal(await db.collection('entries').countDocuments(), 2);
    await s.command('UADMIN', 'CAO', `edit ${manual.entryId}`);
    await eventually(() => latestEditor()?.callback_id === 'yeti_nation_editor');
    assert.equal(writes, 2);
    assert.equal(
      s.f3Requests.some((url) => url.pathname.startsWith('/v1/user/')),
      false,
      'personal editor roles are not required for API-key writes',
    );
  } finally {
    blockReads = false;
    releaseReads?.();
    await s.close();
  }
});
