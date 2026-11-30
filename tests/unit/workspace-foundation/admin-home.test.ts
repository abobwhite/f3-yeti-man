import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adminSettingsError,
  adminSettingsHomeBlocks,
  adminSettingsView,
  readAdminSelection,
  registerAdminSettingsRuntime,
} from '../../../src/modules/workspace-foundation/admin-home.ts';
import type { AdminSettingsDraft } from '../../../src/modules/workspace-foundation/admin-settings.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';

const draft: AdminSettingsDraft = {
  _id: crypto.randomUUID(),
  teamId: 'TONE',
  regionId: crypto.randomUUID(),
  actorUserId: 'UADMIN',
  expectedRevision: 2,
  adminUserIds: ['UADMIN'],
  status: 'editing',
  expiresAt: new Date('2030-01-01'),
};
async function fixture() {
  const handlers = new Map<string, (args: never) => Promise<void>>();
  const acks: unknown[] = [],
    updates: unknown[] = [],
    saved: unknown[] = [],
    closed: unknown[] = [];
  let fail: Error | undefined,
    missingView = false,
    denied = false,
    remoteFailure = false;
  const contexts = createWorkspaceContextProvider(
    {
      collection: (name: string) => ({
        updateOne: async () => ({ matchedCount: 1 }),
        findOne: async () =>
          name === 'installations'
            ? {
                _id: 'TONE',
                teamId: 'TONE',
                appId: 'AAPP',
                installerUserId: 'UADMIN',
                active: true,
                botToken: {},
              }
            : { _id: 'TONE', teamId: 'TONE', regionId: draft.regionId, adminUserIds: ['UADMIN'] },
      }),
    } as never,
    {} as never,
    'AAPP',
  );
  const context = await contexts.resolveWorkspaceContext({
    teamId: 'TONE',
    actorUserId: 'UADMIN',
    appId: 'AAPP',
  });
  const client = {
    users: {
      info: async ({ user }: { user: string }) => ({
        ok: true,
        user: { id: user, team_id: 'TONE', deleted: false },
      }),
    },
    views: {
      open: async () => ({ view: missingView ? {} : { id: 'VONE' } }),
      update: async (value: unknown) => {
        if (remoteFailure) throw new Error('SLACK_TIMEOUT');
        updates.push(value);
      },
    },
  };
  const outcomes: string[] = [];
  let commitFailure = false;
  let queuedDraft = {
    ...draft,
    attempt: 1,
    status: 'queued' as AdminSettingsDraft['status'],
    operationKey: 'admin-job',
    proposedAdminUserIds: ['UADMIN', 'UOTHER'],
  };
  const worker = registerAdminSettingsRuntime({
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
    tenantSlack: { channels: async () => client },
    publishOutcome: async (_c: unknown, notice: string) => {
      if (remoteFailure) throw new Error('SLACK_TIMEOUT');
      outcomes.push(notice);
    },
    app: {
      action: (name: string, fn: (args: never) => Promise<void>) => handlers.set(name, fn),
      view: (
        name: string | { callback_id: string; type: string },
        fn: (args: never) => Promise<void>,
      ) => handlers.set(typeof name === 'string' ? name : `${name.callback_id}:${name.type}`, fn),
      logger: { info: () => {} },
    },
    contexts: { ...contexts, resolveWorkspaceContext: async () => context },
    settings: {
      forOperation: async () => queuedDraft,
      commit: async () => {
        if (commitFailure) throw new Error('ADMIN_REVISION_CONFLICT');
        saved.push('worker-commit');
        queuedDraft = { ...queuedDraft, status: 'saved' };
        return queuedDraft;
      },
      fail: async (_c: unknown, _id: string, _key: string, error: string) => {
        queuedDraft = { ...queuedDraft, status: 'failed', error } as typeof queuedDraft;
      },
      get: async () => {
        if (denied) throw new Error('NOT_FOUND_OR_FORBIDDEN');
        return draft;
      },
      open: async () => {
        if (fail) throw fail;
        return draft;
      },
      queue: async (...args: unknown[]) => {
        if (fail) throw fail;
        saved.push(args);
      },
      cancel: async (...args: unknown[]) => {
        if (fail) throw fail;
        closed.push(args);
      },
    },
  } as never);
  const body = { team: { id: 'TONE' }, user: { id: 'UADMIN' }, trigger_id: 'TRIGGER' };
  const view = {
    private_metadata: draft._id,
    state: { values: { admins: { value: { selected_users: ['UADMIN', 'UOTHER'] } } } },
  };
  return {
    acks,
    outcomes,
    worker,
    job: {
      teamId: 'TONE',
      regionId: draft.regionId,
      payloadRef: draft._id,
      operationKey: 'admin-job',
    },
    commitFail: () => {
      commitFailure = true;
    },
    updates,
    saved,
    closed,
    body,
    view,
    fail: (error: string) => {
      fail = new Error(error);
    },
    deny: () => {
      denied = true;
    },
    remoteFail: () => {
      remoteFailure = true;
    },
    noView: () => {
      missingView = true;
    },
    async run(name: string, override: Record<string, unknown> = {}) {
      const handler = handlers.get(name);
      assert.ok(handler);
      await handler({
        ack: async (v: unknown) => {
          acks.push(v);
        },
        body,
        view,
        client,
        ...override,
      } as never);
    },
  };
}

test('admin controls provide a focused Save/Cancel modal and validated selected members', () => {
  assert.match(JSON.stringify(adminSettingsHomeBlocks()), /yeti_admins_open/);
  const view = adminSettingsView(draft);
  assert.equal(view.submit.text, 'Save');
  assert.equal(view.close.text, 'Cancel');
  assert.equal(view.private_metadata, draft._id);
  assert.match(JSON.stringify(view), /UADMIN/);
  assert.match(JSON.stringify(adminSettingsView(draft, 'Keep one admin')), /Keep one admin/);
  assert.deepEqual(readAdminSelection({ admins: { value: { selected_users: ['UOTHER'] } } }), [
    'UOTHER',
  ]);
  assert.throws(() => readAdminSelection({ admins: { value: {} } }));
  for (const code of [
    'FINAL_ADMIN_REQUIRED',
    'ADMIN_REVISION_CONFLICT',
    'ADMIN_DRAFT_EXPIRED',
    'ADMIN_DRAFT_CLOSED',
    'not an eligible local member',
  ])
    assert.notEqual(adminSettingsError(new Error(code)), adminSettingsError(new Error('UNKNOWN')));
  assert.equal(adminSettingsError({ password: 'sensitive' }).includes('sensitive'), false);
});

test('admin runtime opens actor-bound drafts, saves selected members and leaves Cancel unchanged', async () => {
  const f = await fixture();
  await f.run('yeti_admins_open');
  assert.equal(f.acks.length, 1);
  assert.match(JSON.stringify(f.updates), /Yeti Man admins/);
  await f.run('yeti_admins_save');
  assert.equal(f.saved.length, 1);
  assert.match(JSON.stringify(f.saved), /UOTHER/);
  assert.deepEqual(f.acks.at(-1), { response_action: 'clear' });
  await f.run('yeti_admins_save:view_closed');
  assert.equal(f.closed.length, 1);
  assert.match(JSON.stringify(f.closed), new RegExp(draft._id));
  await f.run('yeti_admins_open', { body: {} });
  const noView = await fixture();
  noView.noView();
  await noView.run('yeti_admins_open');
  assert.equal(noView.updates.length, 0);
});

test('runtime catches stale or denied admin changes without exposing private exception details', async () => {
  const f = await fixture();
  f.fail('ADMIN_REVISION_CONFLICT');
  await f.run('yeti_admins_open');
  assert.match(JSON.stringify(f.updates), /Another admin/);
  await f.run('yeti_admins_save');
  assert.match(JSON.stringify(f.acks.at(-1)), /Another admin/);
  await f.run('yeti_admins_save:view_closed');
  assert.equal(f.saved.length, 0);
  assert.equal(f.closed.length, 0);
});

test('admin submissions acknowledge invalid selections inline and show a closed notice after access is revoked', async () => {
  const invalid = await fixture();
  await invalid.run('yeti_admins_save', { view: { ...invalid.view, state: { values: {} } } });
  assert.match(JSON.stringify(invalid.acks.at(-1)), /errors/);
  assert.equal(invalid.saved.length, 0);
  const denied = await fixture();
  denied.deny();
  denied.fail('NOT_FOUND_OR_FORBIDDEN');
  await denied.run('yeti_admins_save', { body: { user: { id: 'UADMIN' } } });
  assert.match(JSON.stringify(denied.acks.at(-1)), /admin access/);
  const remote = await fixture();
  remote.remoteFail();
  await remote.run('yeti_admins_save');
  assert.equal(remote.saved.length, 1);
  assert.equal(remote.acks.length, 1);
});

test('durable worker reports Home success after commit and replay cannot apply admin settings twice', async () => {
  const f = await fixture();
  await f.run('yeti_admins_save');
  assert.deepEqual(f.acks.at(-1), { response_action: 'clear' });
  assert.equal(f.updates.length, 0);
  const result = await f.worker(f.job as never);
  assert.equal(result.status, 'succeeded');
  assert.match(f.outcomes.at(-1) ?? '', /admins saved/);
  await f.worker(f.job as never);
  assert.equal(f.saved.filter((x) => x === 'worker-commit').length, 1);
});

test('worker preserves failed proposals and retries Home publication without replaying a successful mutation', async () => {
  const failure = await fixture();
  failure.commitFail();
  assert.equal((await failure.worker(failure.job as never)).status, 'failed');
  assert.match(failure.outcomes.at(-1) ?? '', /Another admin/);
  const remote = await fixture();
  remote.remoteFail();
  assert.equal((await remote.worker(remote.job as never)).status, 'pending');
  assert.equal((await remote.worker(remote.job as never)).status, 'pending');
  assert.equal(remote.saved.filter((x) => x === 'worker-commit').length, 1);
});
