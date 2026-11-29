import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('local signed HTTP flow confirms setup, private Save/Modify/Cancel and real durable summary delivery', async () => {
  const s = await httpSmoke();
  const db = s.harness.connection.db;
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const field = (value: string) => ({ value: { value } });
  const modal = () =>
    [...s.views.values()].findLast((view) => view.callback_id === 'yeti_manual_submit');
  try {
    // Readiness stays enforced before the real admin confirmation path.
    assert.equal((await s.command('UADMIN', 'CAO')).status, 200);
    assert.equal(await db.collection('entryDrafts').countDocuments({}), 0);
    await eventually(() => s.responses.length > 0);
    assert.equal(s.responses[0].response_type, 'ephemeral');
    assert.match(String(s.responses[0].text), /Region name and timezone/);
    assert.equal(s.views.size, 0);

    const opened = await s.payload('block_actions', 'UADMIN', {
      actions: [{ action_id: 'yeti_setup_open', block_id: 'setup', type: 'button' }],
    });
    assert.equal(opened.status, 200);
    await eventually(() =>
      [...s.views.values()].some((view) => view.callback_id === 'yeti_setup_submit'),
    );
    const setup = [...s.views.values()].find((view) => view.callback_id === 'yeti_setup_submit');
    assert.ok(setup);
    const configured = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...setup,
        state: {
          values: {
            region: field('Synthetic C1 region'),
            timezone: field('UTC'),
            aos: field(
              'Smoke AO | CAO | mon=05:30;tue=05:30;wed=05:30;thu=05:30;fri=05:30;sat=05:30;sun=05:30',
            ),
            season: field(`smoke | Smoke | ${yesterday} | ${tomorrow}`),
            bands: field('-40:0:5\n1:10:4\n11:18:3\n19:25:2\n26:32:1\n33:120:0'),
            replies: field('OFF'),
            source: field(''),
          },
        },
      },
    });
    assert.equal(configured.status, 200);
    assert.equal(await configured.text(), '');
    await eventually(async () => (await db.collection('seasons').countDocuments({})) === 1);
    assert.equal(
      (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.confirmedBy,
      'UADMIN',
    );
    await s.command('UADMIN', 'CAO');
    await eventually(() => !!modal());
    const initial = modal();
    assert.ok(initial);
    assert.match(JSON.stringify(initial), /AO: Smoke AO/);
    assert.equal(s.messages.size, 0);
    await s.payload('view_closed', 'UADMIN', { view: initial });
    const initialId = JSON.parse(String(initial.private_metadata)).id;
    await eventually(
      async () =>
        !!(await db
          .collection('entryDrafts')
          .findOne({ _id: initialId, actorUserId: 'UADMIN', status: 'cancelled' })),
    );
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: initialId }),
      0,
    );

    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.equal(s.messages.size, 0);

    await s.command('UADMIN', 'COTHER');
    await eventually(() => !!modal() && modal()?.id !== initial.id);
    const draft = modal();
    assert.ok(draft);
    assert.match(JSON.stringify(draft), /static_select/);
    const config = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    const aoId = config?.aos[0].aoId;
    const values = {
      ao: { manual_field: { selected_option: { value: aoId } } },
      date: { manual_field: { selected_date: yesterday } },
      time_0: { manual_field: { selected_time: '05:30' } },
      temperature: field('20'),
      pax: { value: { selected_users: ['UPAX'] } },
      offset: field(''),
    };
    const accepted = await s.payload('view_submission', 'UADMIN', {
      view: { ...draft, state: { values } },
    });
    assert.equal(accepted.status, 200);
    assert.match(await accepted.text(), /Save accepted/);
    await eventually(() => s.messages.size === 1);
    await eventually(
      async () => (await db.collection('entryDrafts').countDocuments({ status: 'saved' })) === 1,
    );
    const saved = await db.collection('entries').findOne({ teamId: 'TLOCAL' });
    assert.ok(saved);
    const summary = [...s.messages.values()][0];
    assert.equal(summary.channel, 'CAO');
    assert.match(summary.text, /Submitted by <@UADMIN>/);
    assert.match(summary.text, /2 points per PAX/);
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.paxUserIds, ['UPAX']);

    const action = () => ({
      container: { type: 'message', channel_id: 'CAO', message_ts: summary.ts },
      channel: { id: 'CAO' },
      actions: [
        {
          action_id: 'yeti_entry_modify',
          block_id: 'modify',
          type: 'button',
          value: saved.entryId,
        },
      ],
    });
    const priorId = modal()?.id;
    await s.payload('block_actions', 'UOTHER', action());
    await eventually(() => !!modal() && modal()?.id !== priorId);
    const cancelled = modal();
    assert.ok(cancelled);
    const before = summary.text;
    await s.payload('view_closed', 'UOTHER', { view: cancelled });
    const cancelledId = JSON.parse(String(cancelled.private_metadata)).id;
    await eventually(
      async () =>
        !!(await db
          .collection('entryDrafts')
          .findOne({ _id: cancelledId, actorUserId: 'UOTHER', status: 'cancelled' })),
    );
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: cancelledId }),
      0,
    );

    assert.equal(summary.text, before);
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 1);

    await s.payload('block_actions', 'UOTHER', action());
    await eventually(() => !!modal() && modal()?.id !== cancelled.id);
    const edit = modal();
    assert.ok(edit);
    const edited = {
      ...values,
      temperature: field('0'),
      pax: { value: { selected_users: ['UOTHER'] } },
      historical_0: { value: { selected_options: [{ value: 'UPAX' }] } },
    };
    const modify = await s.payload('view_submission', 'UOTHER', {
      view: { ...edit, state: { values: edited } },
    });
    assert.equal(modify.status, 200);
    assert.match(await modify.text(), /Save accepted/);
    await eventually(() => summary.text.includes('Last modified by <@UOTHER>'));
    assert.match(summary.text, /Submitted by <@UADMIN>/);
    assert.match(summary.text, /5 points per PAX/);
    const current = await db.collection('entries').findOne({ entryId: saved.entryId });
    assert.equal(current?.version, 2);
    assert.deepEqual(new Set(current?.paxUserIds), new Set(['UPAX', 'UOTHER']));
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 2);
    assert.equal(await db.collection('operationReceipts').countDocuments({}), 2);
    assert.equal(s.messages.size, 1);
    // A replayed/stale Cancel only closes that actor's disposable form.
    await s.payload('view_closed', 'UOTHER', { view: cancelled });
    assert.equal(
      (await db.collection('entryDrafts').findOne({ _id: cancelledId }))?.status,
      'cancelled',
    );
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 2);
    assert.ok(s.methods.every((method) => !method.startsWith('f3.')));
  } finally {
    await s.close();
  }
});
