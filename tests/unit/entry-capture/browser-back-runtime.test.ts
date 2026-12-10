import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModalView } from '@slack/types';
import { registerAdminBrowser } from '../../../src/modules/entry-capture/admin-browser.ts';
import type { BrowserState } from '../../../src/modules/entry-capture/browser-state.ts';
import type { AdminEntryList } from '../../../src/modules/entry-ledger/admin-entries.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

type Listener = (args: Record<string, unknown>) => Promise<void>;
function fixture(failure?: 'admin' | 'state' | 'list') {
  const f = manualFixture();
  const context = {
    teamId: 'TONE',
    regionId: f.config.regionId,
    actorUserId: 'UADMIN',
    installationId: 'TONE',
  };
  const state: BrowserState = {
    ...context,
    _id: crypto.randomUUID(),
    query: { season: 'all', status: 'archived', sort: 'oldest', aoId: f.aoId },
    cursor: crypto.randomUUID(),
    expiresAt: f.now,
    createdAt: f.now,
  };
  const list: AdminEntryList = {
    query: state.query,
    config: f.config,
    seasons: [],
    rows: [],
    total: 0,
    selectionRequired: false,
  };
  const listeners = new Map<string, Listener>();
  const calls: string[] = [];
  registerAdminBrowser({
    app: {
      action() {},
      options() {},
      view(criteria: string, listener: Listener) {
        if (typeof criteria === 'string') listeners.set(criteria, listener);
      },
    } as never,
    resolve: async (team, actor) => {
      assert.equal(team, context.teamId);
      assert.equal(actor, context.actorUserId);
      calls.push('resolve');
      return context;
    },
    requireAdmin: async () => {
      calls.push('authorize');
      if (failure === 'admin') throw new Error('FORBIDDEN');
    },
    states: {
      async get(c: unknown, id: string) {
        calls.push('state');
        assert.equal(c, context);
        assert.equal(id, state._id);
        if (failure === 'state') throw new Error('BROWSER_EXPIRED');
        return state;
      },
      async save(c: unknown, query: unknown, cursor: string) {
        assert.equal(c, context);
        assert.deepEqual(query, state.query);
        assert.equal(cursor, state.cursor);
        return state;
      },
    } as never,
    ledger: {
      async list(c: unknown, query: unknown, cursor: string) {
        calls.push('list');
        assert.equal(c, context);
        assert.deepEqual(query, state.query);
        assert.equal(cursor, state.cursor);
        if (failure === 'list') throw new Error('DATABASE_UNAVAILABLE');
        return list;
      },
    } as never,
    capture: {} as never,
    openNation: async () => {},
    enqueue: async () => ({}) as never,
    publish: async () => {},
    labels: async () => [],
  });
  return {
    state,
    calls,
    async back() {
      let response: { response_action: string; view: ModalView } | undefined;
      let visible: ModalView | undefined;
      let acknowledgments = 0;
      const listener = listeners.get('yeti_browser_detail_view');
      assert.ok(listener);
      await listener({
        ack: async (value: typeof response) => {
          acknowledgments++;
          response = value;
        },
        body: { team: { id: context.teamId }, user: { id: context.actorUserId } },
        view: { id: 'VENTRY', private_metadata: state._id },
        client: {
          views: {
            async update({ view }: { view: ModalView }) {
              visible = view;
            },
          },
        },
      });
      // ExpressReceiver's processBeforeResponse sends the ack after the listener finishes.
      assert.equal(acknowledgments, 1);
      assert.equal(response?.response_action, 'update');
      visible = response?.view;
      assert.ok(visible);
      return visible;
    },
  };
}

test('footer Back returns the complete Entries view in the HTTP response without a later loading overwrite', async () => {
  const f = fixture();
  const visible = await f.back();
  assert.equal(visible.callback_id, 'yeti_browser');
  assert.equal(visible.private_metadata, f.state._id);
  assert.match(JSON.stringify(visible), /Archived/);
  assert.match(JSON.stringify(visible), /Oldest/);
  assert.doesNotMatch(JSON.stringify(visible), /Loading entries/);
  assert.deepEqual(f.calls, ['resolve', 'authorize', 'state', 'list']);
});

test('footer Back returns terminal access, expiry and load errors rather than a permanent loading view', async () => {
  for (const failure of ['admin', 'state', 'list'] as const) {
    const f = fixture(failure);
    const visible = await f.back();
    const text = JSON.stringify(visible);
    assert.doesNotMatch(text, /Loading entries/);
    assert.match(text, /admin access|expired|not changed/);
    if (failure === 'admin') assert.deepEqual(f.calls, ['resolve', 'authorize']);
    if (failure === 'state') assert.deepEqual(f.calls, ['resolve', 'authorize', 'state']);
  }
});
