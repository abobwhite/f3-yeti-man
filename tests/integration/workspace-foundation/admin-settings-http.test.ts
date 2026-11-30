import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('processBeforeResponse admin Save queues before clear and durable Home success cannot be overwritten by a loading ack', async () => {
  const s = await httpSmoke();
  const db = s.harness.connection.db;
  const open = async () => {
    const response = await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_admins_open' }],
    });
    assert.equal(response.status, 200);
    const modal = [...s.views.values()].findLast((v) => v.callback_id === 'yeti_admins_save');
    assert.ok(modal);
    return modal;
  };
  try {
    const modal = await open();
    const updateCount = s.methods.filter((m) => m === 'views.update').length;
    const save = await s.payload('view_submission', 'UADMIN', {
      view: { ...modal, state: { values: { admins: { value: { selected_users: ['UADMIN'] } } } } },
    });
    assert.equal(save.status, 200);
    assert.deepEqual(await save.json(), { response_action: 'clear' });
    // The old bug called views.update(saved) in the listener, then the deferred HTTP
    // ack replaced it with "Saving…". This path sends no modal updates on Save.
    assert.equal(s.methods.filter((m) => m === 'views.update').length, updateCount);
    await eventually(
      async () =>
        (await db.collection('adminSettingsDrafts').findOne({ _id: modal.private_metadata }))
          ?.status === 'saved',
    );
    await eventually(() =>
      [...s.views.values()].some(
        (v) => v.type === 'home' && JSON.stringify(v).includes('Designated admins saved.'),
      ),
    );
    assert.equal(await db.collection('adminSettingsAudit').countDocuments({}), 1);
    const invalid = await open();
    const rejected = await s.payload('view_submission', 'UADMIN', {
      view: { ...invalid, state: { values: { admins: { value: { selected_users: ['UBOT'] } } } } },
    });
    assert.deepEqual(await rejected.json(), { response_action: 'clear' });
    await eventually(
      async () =>
        (await db.collection('adminSettingsDrafts').findOne({ _id: invalid.private_metadata }))
          ?.status === 'failed',
    );
    await eventually(() =>
      [...s.views.values()].some(
        (v) => v.type === 'home' && JSON.stringify(v).includes('Admin settings were not saved.'),
      ),
    );
    const retained = await open();
    assert.match(JSON.stringify(retained), /UBOT/);
    assert.match(JSON.stringify(retained), /active human/);
    const cancel = await s.payload('view_closed', 'UADMIN', { view: retained });
    assert.equal(cancel.status, 200);
    await eventually(
      async () =>
        (await db.collection('adminSettingsDrafts').findOne({ _id: retained.private_metadata }))
          ?.status === 'cancelled',
    );
    assert.equal(await db.collection('adminSettingsAudit').countDocuments({}), 1);
    assert.deepEqual((await db.collection('regions').findOne({ teamId: 'TLOCAL' }))?.adminUserIds, [
      'UADMIN',
    ]);
  } finally {
    await s.close();
  }
});
