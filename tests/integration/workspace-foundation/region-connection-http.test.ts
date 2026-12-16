import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed regional connection saves only on explicit admin Save, keeps keys private, retries errors, and acknowledges slow validation promptly', async () => {
  let hold = false,
    release: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const s = await httpSmoke({
    connectRegion: false,
    nationRead: async (url) => {
      if (hold && url.pathname === '/v1/org/mine') {
        await barrier;
        return { orgs: [{ id: 10, roles: ['editor'] }] };
      }
    },
  });
  const db = s.harness.connection.db;
  const latest = () =>
    [...s.views.values()].findLast((v) => v.callback_id === 'yeti_region_connection');
  async function open(actor = 'UADMIN') {
    const previous = new Set(s.views.keys());
    await s.payload('block_actions', actor, {
      actions: [{ type: 'button', action_id: 'yeti_region_connection_open' }],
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
            regional_key: { regional_key: { type: 'plain_text_input', value: key } },
            regional_region: {
              regional_region: { type: 'external_select', selected_option: { value: '10' } },
            },
          },
        },
      },
    });
  }
  try {
    const initial = await open();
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
    assert.equal(response.view.blocks[0].type, 'alert');
    assert.ok(!JSON.stringify(response).includes('invalid-private-value'));
    assert.equal(await db.collection('nationConnections').countDocuments(), 0);
    const saved = await submit(form, 'synthetic-regional-key');
    assert.equal((await saved.json()).response_action, 'clear');
    const row = await db.collection('nationConnections').findOne({ teamId: 'TLOCAL' });
    assert.equal(row?.version, 1);
    assert.ok(!JSON.stringify(row).includes('synthetic-regional-key'));
    const replacement = await open();
    hold = true;
    const started = Date.now();
    const slow = await submit(replacement, 'synthetic-regional-key');
    const pending = await slow.json();
    assert.equal(pending.response_action, 'update');
    assert.ok(Date.now() - started < 2800);
    assert.equal(pending.view.callback_id, 'yeti_region_connection_status');
    release?.();
    await eventually(
      async () =>
        (await db.collection('nationConnections').findOne({ teamId: 'TLOCAL' }))?.version === 2,
    );
    await eventually(() =>
      [...s.views.values()].some(
        (v) =>
          v.callback_id === 'yeti_region_connection_status' &&
          JSON.stringify(v).includes('connection saved'),
      ),
    );
    assert.equal(await db.collection('nationConnectionAudit').countDocuments(), 2);
    assert.equal(await db.collection('regionConfigurations').countDocuments(), 0);
  } finally {
    release?.();
    await s.close();
  }
});
