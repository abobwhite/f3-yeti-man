import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('the Region editor replaces and restores a saved regional credential without rerunning setup', async () => {
  let denyCatalog = false;
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
    },
    nationRead: (url) => {
      if (denyCatalog && url.pathname === '/v1/event') return new Response('', { status: 403 });
    },
  });
  const db = s.harness.connection.db;
  const connections = db.collection('nationConnections');
  const scope = { teamId: 'TLOCAL' };
  async function regionEditor() {
    const previous = new Set(s.views.keys());
    await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_settings_region' }],
    });
    await eventually(() =>
      [...s.views].some(([id, v]) => !previous.has(id) && v.callback_id === 'yeti_setup_submit'),
    );
    const view = [...s.views].findLast(
      ([id, v]) => !previous.has(id) && v.callback_id === 'yeti_setup_submit',
    )?.[1];
    assert.ok(view);
    return view;
  }
  async function submit(view: Record<string, unknown>, value: string) {
    const response = await s.payload('view_submission', 'UADMIN', {
      view: { ...view, state: { values: { wizard_regional_key: { value: { value } } } } },
    });
    assert.equal(response.status, 200);
    const ack = await response.json();
    assert.equal(ack.response_action, 'update');
    return { ...ack.view, id: view.id } as Record<string, unknown>;
  }
  try {
    await eventually(async () => !!(await db.collection('regionConfigurations').findOne(scope)));
    const settings = await db.collection('regionConfigurations').findOne(scope);
    assert.ok(settings);
    const original = await connections.findOne(scope);
    assert.ok(original?.credential);
    const form = await regionEditor();
    assert.match(JSON.stringify(form), /Replacement regional API key/);
    assert.doesNotMatch(JSON.stringify(form), /wizard_field_region/);
    denyCatalog = true;
    const retry = await submit(form, 'synthetic-regional-key');
    assert.match(JSON.stringify(retry), /F3 Nation App is unavailable/);
    assert.deepEqual(await connections.findOne(scope), original);
    denyCatalog = false;
    const review = await submit(retry, 'synthetic-regional-key');
    assert.match(JSON.stringify(review), /Review/);
    assert.doesNotMatch(JSON.stringify(review), /wizard_regional_key|synthetic-regional-key/);
    assert.equal((await connections.findOne(scope))?.version, 2);
    await s.payload('view_closed', 'UADMIN', { view: review });
    await connections.updateOne(scope, { $unset: { credential: '' } });
    await s.event({
      type: 'event_callback',
      team_id: 'TLOCAL',
      event_id: 'E_REGION_REPAIR',
      event: { type: 'app_home_opened', tab: 'home', user: 'UADMIN' },
    });
    await eventually(() => JSON.stringify([...s.views.values()]).includes('yeti_settings_region'));
    const home = [...s.views.values()].findLast((v) => v.type === 'home');
    assert.doesNotMatch(JSON.stringify(home), /yeti_settings_seasons|yeti_region_connection_open/);
    const repair = await regionEditor();
    assert.match(JSON.stringify(repair), /Regional API key/);
    assert.doesNotMatch(JSON.stringify(repair), /Replacement regional API key|wizard_field_region/);
    const restored = await submit(repair, 'synthetic-regional-key');
    assert.match(JSON.stringify(restored), /Review/);
    assert.equal((await connections.findOne(scope))?.version, 3);
    assert.deepEqual(await db.collection('regionConfigurations').findOne(scope), settings);
  } finally {
    await s.close();
  }
});
