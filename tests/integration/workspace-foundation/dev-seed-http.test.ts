import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('opt-in startup seed waits for real OAuth then makes private capture usable without configuration clicks', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      regionName: 'Seeded HTTP sandbox',
      aos: [{ name: 'Seed AO', channelId: 'CAO' }],
    },
  });
  try {
    const db = s.harness.connection.db;
    await eventually(
      async () =>
        (await db.collection('regionConfigurations').countDocuments({ teamId: 'TLOCAL' })) === 1,
    );
    assert.equal(await db.collection('seasons').countDocuments({ teamId: 'TLOCAL' }), 1);
    assert.equal(await db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.equal(s.messages.size, 0);
    assert.equal((await s.command('UADMIN', 'CAO')).status, 200);
    await eventually(() =>
      [...s.views.values()].some((view) => view.callback_id === 'yeti_manual_submit'),
    );
    const editor = [...s.views.values()].find((view) => view.callback_id === 'yeti_manual_submit');
    assert.ok(editor);
    assert.match(JSON.stringify(editor), /Seeded HTTP sandbox/);
    await s.payload('view_closed', 'UADMIN', { view: editor });
    await eventually(
      async () =>
        (await db.collection('entryDrafts').countDocuments({ status: 'cancelled' })) === 1,
    );
    assert.equal(s.messages.size, 0);
  } finally {
    await s.close();
  }
});
