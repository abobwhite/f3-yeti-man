import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed first setup step requires a regional key and advances in the same wizard after validation', async () => {
  let regionUnavailable = false,
    hold = false,
    release: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const s = await httpSmoke({
    connectRegion: false,
    nationRead: async (url) => {
      if (regionUnavailable && url.pathname === '/v1/org/id/10')
        return new Response('', { status: 403 });
      if (hold && url.pathname === '/v1/org/mine') {
        await barrier;
        return { orgs: [{ id: 10, roles: ['editor'] }] };
      }
    },
  });
  const db = s.harness.connection.db;
  const latest = () => [...s.views.values()].findLast((v) => v.callback_id === 'yeti_setup_submit');
  async function open(actor = 'UADMIN') {
    const previous = new Set(s.views.keys());
    await s.payload('block_actions', actor, {
      actions: [{ type: 'button', action_id: 'yeti_setup_open' }],
    });
    await eventually(() => !!latest() && !previous.has(String(latest()?.id)));
    const value = latest();
    assert.ok(value);
    return value;
  }
  async function submit(view: Record<string, unknown>, key: string, actor = 'UADMIN') {
    return s.payload('view_submission', actor, {
      view: {
        ...view,
        state: {
          values: {
            wizard_regional_key: { value: { type: 'plain_text_input', value: key } },
            f3_region: {
              wizard_field_region: { type: 'external_select', selected_option: { value: '10' } },
            },
          },
        },
      },
    });
  }
  try {
    await s.event({
      type: 'event_callback',
      team_id: 'TLOCAL',
      event_id: 'E_REGION_SETUP',
      event: { type: 'app_home_opened', tab: 'home', user: 'UADMIN' },
    });
    await eventually(() => JSON.stringify([...s.views.values()]).includes('yeti_setup_open'));
    const home = JSON.stringify([...s.views.values()]);
    assert.match(home, /yeti_admins_open/);
    assert.doesNotMatch(home, /yeti_settings_seasons|yeti_region_connection_open/);
    await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_settings_seasons' }],
    });
    await eventually(() =>
      JSON.stringify([...s.views.values()]).includes('Complete initial configuration'),
    );
    const initial = await open();
    assert.match(JSON.stringify(initial), /wizard_regional_key/);
    assert.ok(!JSON.stringify(initial).includes('synthetic-regional-key'));
    await s.payload('view_closed', 'UADMIN', { view: initial });
    assert.equal(await db.collection('nationConnections').countDocuments(), 0);
    const form = await open();
    const denied = await submit(form, 'synthetic-regional-key', 'UPAX');
    assert.equal((await denied.json()).response_action, 'update');
    assert.equal(await db.collection('nationConnections').countDocuments(), 0);
    const failure = await submit(form, 'invalid-private-value');
    const response = await failure.json();
    assert.equal(response.response_action, 'update');
    assert.match(JSON.stringify(response.view), /could not validate this key/i);
    assert.ok(!JSON.stringify(response).includes('invalid-private-value'));
    assert.equal(await db.collection('nationConnections').countDocuments(), 0);
    const invalidForm = { ...response.view, id: form.id };
    const missing = await submit(invalidForm, '');
    assert.match(JSON.stringify(await missing.json()), /regional API key/i);
    hold = true;
    const started = Date.now();
    const saved = await submit(invalidForm, 'synthetic-regional-key');
    const pending = await saved.json();
    assert.equal(pending.response_action, 'update');
    assert.ok(Date.now() - started < 2800);
    assert.match(JSON.stringify(pending.view), /Validating/);
    release?.();
    await eventually(() => JSON.stringify(s.views.get(String(form.id))).includes('Map each F3'));
    const row = await db.collection('nationConnections').findOne({ teamId: 'TLOCAL' });
    assert.equal(row?.version, 1);
    assert.ok(!JSON.stringify(row).includes('synthetic-regional-key'));
    assert.ok(
      !JSON.stringify(await db.collection('configurationDrafts').find().toArray()).includes(
        'synthetic-regional-key',
      ),
    );
    assert.equal(await db.collection('nationConnectionAudit').countDocuments(), 1);
    assert.equal(await db.collection('regionConfigurations').countDocuments(), 0);
    const latestRequest = s.f3Requests.length;
    const reopened = await open();
    assert.match(JSON.stringify(reopened), /Synthetic F3 region \(#10\)/);
    assert.deepEqual(
      s.f3Requests.slice(latestRequest).map((request) => request.pathname),
      ['/v1/org/id/10'],
    );
    regionUnavailable = true;
    const blocked = await open();
    assert.match(JSON.stringify(blocked), /Region #10/);
    assert.match(JSON.stringify(blocked), /Replacement regional API key/);
  } finally {
    release?.();
    await s.close();
  }
});
