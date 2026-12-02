import assert from 'node:assert/strict';
import test from 'node:test';
import { editorView, privateStatusView } from '../../../src/modules/entry-capture/editor.ts';
import { registerManualCapture } from '../../../src/modules/entry-capture/manual-runtime.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const f = manualFixture();
  let draft = {
    ...f.draft,
    operationKey: 'manual',
    viewId: 'VONE',
    duplicate: true,
    errorCode: `ENTRY_ALREADY_EXISTS:${f.draft._id}`,
    resultViewStarted: false,
    resultViewHash: undefined as string | undefined,
  };
  let view = { ...editorView(draft, f.config), id: 'VONE', hash: 'initial' };
  const views = new Map([[view.id, view]]);
  let sequence = 0;
  let workerUpdates = 0;
  let rejectedUpdates = 0;
  let pause:
    | { reached: ReturnType<typeof deferred>; release: ReturnType<typeof deferred> }
    | undefined;
  const listeners = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  const context = { teamId: 'TONE', regionId: f.config.regionId, actorUserId: 'UADMIN' };
  const client = {
    views: {
      async open() {
        // The user closed the previous modal before invoking the resume command.
        view = { ...view, id: 'VRESUMED' };
        return { ok: true, view: { id: 'VRESUMED' } };
      },
      async update(args: { token?: string; view_id: string; hash?: string; view: typeof view }) {
        if (args.token) {
          workerUpdates++;
          if (pause) {
            const waiting = pause;
            pause = undefined;
            waiting.reached.resolve();
            await waiting.release.promise;
          }
        }
        if (args.hash && args.hash !== views.get(args.view_id)?.hash) {
          rejectedUpdates++;
          throw new Error('hash_conflict');
        }
        const updated = { ...args.view, id: args.view_id, hash: `hash-${++sequence}` };
        views.set(updated.id, updated);
        if (updated.id === view.id) view = updated;
        return { ok: true, view: updated };
      },
    },
  };
  const app = {
    client,
    logger: { info() {} },
    command(name: string, listener: (args: Record<string, unknown>) => Promise<unknown>) {
      listeners.set(name, listener);
    },
    options() {},
    view() {},
    action(name: string, listener: (args: Record<string, unknown>) => Promise<unknown>) {
      listeners.set(name, listener);
    },
  };
  const capture = {
    async process() {
      return {
        draft: { ...draft },
        entry: { entryId: draft._id, status: 'active' },
        duplicate: true,
      };
    },
    async reopen() {
      return { draft: { ...draft }, view: editorView(draft, f.config) };
    },
    async change() {
      draft = {
        ...draft,
        version: draft.version + 1,
        values: { ...draft.values, temperatureF: '99' },
      };
      return editorView(draft, f.config);
    },
    async recover() {
      return privateStatusView(`Use /yeti resume ${draft._id} for retained input.`, 'error', draft);
    },
    async resume() {
      draft = { ...draft, _id: 'f650a732-cace-4e80-9ab6-d258985bd53f', version: 1 };
      return editorView(draft, f.config);
    },
  };
  const handle = registerManualCapture({
    app: app as never,
    appId: 'AAPP',
    capture: capture as never,
    contexts: {
      async resolveWorkspaceContext() {
        return context;
      },
    } as never,
    configuration: {
      async getSetupStatus() {
        return { ready: true };
      },
    } as never,
    tenantSlack: {
      async token() {
        return 'test';
      },
      async channels() {
        return {};
      },
    } as never,
    summaries: {
      delivery: {
        async confirmation() {
          return { text: 'Saved.' };
        },
      },
    } as never,
    drafts: {
      async operationActor() {
        return 'UADMIN';
      },
      async get() {
        return { ...draft };
      },
      async claimResultView(_context: unknown, expected: typeof draft) {
        if (draft.version !== expected.version || draft.resultViewStarted) return false;
        draft.resultViewStarted = true;
        return true;
      },
      async recordResultViewHash(_context: unknown, expected: typeof draft, hash: string) {
        if (draft.version === expected.version && draft.operationKey === expected.operationKey)
          draft.resultViewHash = hash;
      },
    } as never,
  });
  return {
    run: () =>
      handle({
        teamId: 'TONE',
        regionId: f.config.regionId,
        payloadRef: draft._id,
        operationKey: 'manual',
      } as never),
    pauseWorker() {
      const waiting = { reached: deferred(), release: deferred() };
      pause = waiting;
      return waiting;
    },
    async change() {
      const listener = listeners.get('manual_field');
      assert.ok(listener);
      await listener({
        ack: async () => {},
        client,
        body: {
          team: { id: 'TONE' },
          user: { id: 'UADMIN' },
          actions: [{ block_id: 'date' }],
          view: { ...view, state: { values: f.state(f.values) } },
        },
      });
    },
    async recover() {
      const listener = listeners.get('yeti_manual_recover');
      assert.ok(listener);
      await listener({
        ack: async () => {},
        client,
        body: {
          team: { id: 'TONE' },
          user: { id: 'UADMIN' },
          trigger_id: 'RECOVERY_TRIGGER',
          view,
        },
      });
    },
    async resume() {
      const listener = listeners.get('/yeti');
      assert.ok(listener);
      await listener({
        ack: async () => {},
        client,
        respond: async () => {},
        command: {
          team_id: 'TONE',
          user_id: 'UADMIN',
          channel_id: 'CAO',
          trigger_id: 'RESUME_TRIGGER',
          text: `resume ${draft._id}`,
        },
      });
    },
    current: () => view,
    counts: () => ({ workerUpdates, rejectedUpdates }),
    draft: () => draft,
  };
}

test('a delayed worker result cannot replace a newer editor after its version guard', async () => {
  const h = fixture();
  await h.run();
  assert.ok(h.draft().resultViewHash);
  const waiting = h.pauseWorker();
  const stale = h.run();
  await waiting.reached.promise;
  await h.change();
  assert.match(JSON.stringify(h.current()), /"initial_value":"99"/);
  const latestHash = h.current().hash;
  waiting.release.resolve();
  await stale;
  assert.equal(h.current().hash, latestHash);
  assert.match(JSON.stringify(h.current()), /"initial_value":"99"/);
  assert.equal(h.counts().rejectedUpdates, 1);
});

test('concurrent worker attempts consume only one initial hashless result render', async () => {
  const h = fixture();
  const waiting = h.pauseWorker();
  const first = h.run();
  await waiting.reached.promise;
  await h.run();
  assert.equal(h.counts().workerUpdates, 1);
  assert.equal(h.draft().resultViewStarted, true);
  waiting.release.resolve();
  await first;
  assert.ok(h.draft().resultViewHash);
  assert.equal(h.counts().workerUpdates, 1);
});

test('uncertain first delivery recovers into a separate modal that survives the old response', async () => {
  const h = fixture();
  const waiting = h.pauseWorker();
  const first = h.run();
  await waiting.reached.promise;
  await h.recover();
  assert.match(JSON.stringify(h.current()), /yeti resume/);
  assert.equal(h.current().submit, undefined);
  await h.resume();
  assert.equal(h.current().id, 'VRESUMED');
  await h.change();
  const latestHash = h.current().hash;
  waiting.release.resolve();
  await first;
  assert.equal(h.current().id, 'VRESUMED');
  assert.equal(h.current().hash, latestHash);
  assert.match(JSON.stringify(h.current()), /"initial_value":"99"/);
});
