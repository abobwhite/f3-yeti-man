import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed Integrations UI proposes downrange without saving, Cancel discards, Save replaces and clearing remains disabled', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
    },
    downrangeChannelId: 'CDOWN',
  });
  const db = s.harness.connection.db;
  const config = () => db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
  async function open() {
    const before = new Set(s.views.keys());
    await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_settings_integrations' }],
    });
    await eventually(() =>
      [...s.views].some(
        ([id, view]) => !before.has(id) && view.callback_id === 'yeti_setup_submit',
      ),
    );
    const view = [...s.views].findLast(
      ([id, view]) => !before.has(id) && view.callback_id === 'yeti_setup_submit',
    )?.[1];
    assert.ok(view);
    return view;
  }
  async function save(view: Record<string, unknown>, channel: string | null) {
    const response = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...view,
        state: { values: { downrange_channel: { value: { selected_channel: channel } } } },
      },
    });
    assert.equal(response.status, 200);
    const ack = await response.json();
    assert.equal(ack.response_action, 'update');
    const review = { ...ack.view, id: view.id };
    assert.match(
      JSON.stringify(review),
      channel ? new RegExp(channel) : /Downrange channel: Disabled/,
    );
    const accepted = await s.payload('view_submission', 'UADMIN', {
      view: { ...review, state: { values: {} } },
    });
    assert.equal((await accepted.json()).response_action, 'clear');
  }
  try {
    await eventually(async () => (await config())?.revision === 1);
    const before = await config();
    assert.ok(before);
    const seasons = await db.collection('seasons').find({}).toArray();
    const proposed = await open();
    assert.match(JSON.stringify(proposed), /"initial_channel":"CDOWN"/);
    assert.deepEqual(await config(), before);
    await s.payload('view_closed', 'UADMIN', { view: proposed });
    const draftId = JSON.parse(String(proposed.private_metadata)).id;
    await eventually(
      async () =>
        (await db.collection('configurationDrafts').findOne({ _id: draftId }))?.status ===
        'cancelled',
    );
    assert.deepEqual(await config(), before);
    await save(await open(), 'CREPLACED');
    await eventually(async () => (await config())?.downrangeChannelId === 'CREPLACED');
    await eventually(() =>
      /CREPLACED/.test(JSON.stringify([...s.views.values()].findLast((v) => v.type === 'home'))),
    );
    const selected = await open();
    assert.match(JSON.stringify(selected), /"initial_channel":"CREPLACED"/);
    const listsBeforeClear = s.methods.filter((method) => method === 'conversations.list').length;
    await save(selected, null);
    await eventually(async () => (await config())?.downrangeChannelId === null);
    const empty = await open();
    assert.doesNotMatch(JSON.stringify(empty), /initial_channel/);
    assert.equal(
      s.methods.filter((method) => method === 'conversations.list').length,
      listsBeforeClear,
    );
    assert.deepEqual(await db.collection('seasons').find({}).toArray(), seasons);
    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 0);
    assert.equal(await db.collection('configurationRevisions').countDocuments({}), 3);
    await eventually(() =>
      /Downrange channel: Disabled/.test(
        JSON.stringify([...s.views.values()].findLast((v) => v.type === 'home')),
      ),
    );
  } finally {
    await s.close();
  }
});
