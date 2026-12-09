import assert from 'node:assert/strict';
import test from 'node:test';
import { registerConfigurationRuntime } from '../../../src/modules/workspace-foundation/configuration-runtime.ts';
import {
  readWizardMetadata,
  registerSetupHandlers,
} from '../../../src/modules/workspace-foundation/setup-handlers.ts';
import { configurationRuntimeFixture } from '../../fixtures/configuration-runtime.ts';

async function setup() {
  const f = await configurationRuntimeFixture();
  registerSetupHandlers({ ...f, appId: 'AAPP' } as never);
  return f;
}
test('region option loads acknowledge only authenticated draft requests and isolate upstream errors', async () => {
  const f = await setup();
  const body = { ...f.body(), type: 'block_suggestion', block_id: 'f3_region', value: 'Off' };
  await f.run('wizard_field_region', { body });
  assert.match(JSON.stringify(f.acknowledged.at(-1)), /Official Region/);
  f.failure('F3_API_UNAVAILABLE');
  await f.run('wizard_field_region', { body });
  assert.deepEqual(f.acknowledged.at(-1), { options: [] });
  await f.run('wizard_field_region', {
    body: { ...body, view: { ...body.view, private_metadata: '{}' } },
  });
  assert.deepEqual(f.acknowledged.at(-1), { options: [] });
  await f.run('wizard_field_region', { body: { ...body, block_id: 'foreign' } });
  assert.deepEqual(f.acknowledged.at(-1), { options: [] });
});
test('Home distinguishes current roles, pending saves and failed drafts without exposing configuration controls to members', async () => {
  const f = await setup();
  await f.run('app_home_opened', { event: { tab: 'messages' } });
  assert.equal(f.published.length, 0);
  f.setDraft({ status: 'queued' });
  await f.run('app_home_opened');
  assert.match(JSON.stringify(f.published.at(-1)), /pending/);
  f.setDraft({ status: 'editing', error: 'Select an AO channel.' });
  await f.run('app_home_opened');
  assert.match(JSON.stringify(f.published.at(-1)), /Select an AO/);
  f.deny();
  await f.run('app_home_opened');
  assert.equal(JSON.stringify(f.published.at(-1)).includes('yeti_setup_open'), false);
});
test('open acknowledges first, opens a loading modal before data work and refuses ineligible members privately', async () => {
  const f = await setup();
  await f.run('yeti_setup_open', { body: {} });
  assert.deepEqual(f.calls, ['ack']);
  f.calls.length = 0;
  await f.run('yeti_setup_open');
  assert.deepEqual(f.calls, ['ack', 'open', 'draft-open', 'attach', 'update']);
  assert.match(JSON.stringify(f.updates.at(-1)), /F3 Nation App region/);
  const g = await setup();
  g.ineligible();
  await g.run('yeti_setup_open');
  assert.equal(g.calls.includes('draft-open'), false);
  assert.match(JSON.stringify(g.updates), /member|channel/);
  const h = await setup();
  h.noView();
  await h.run('yeti_setup_open');
  assert.deepEqual(h.calls, ['ack', 'open']);
});
test('submit navigates drafts, queues only on Review and safely acknowledges malformed or revoked forms', async () => {
  const f = await setup();
  await f.run('yeti_setup_submit');
  assert.ok(f.calls.includes('change'));
  assert.equal(f.calls.includes('queue'), false);
  f.setDraft({ route: { step: 'review', page: 0 } });
  await f.run('yeti_setup_submit');
  assert.ok(f.calls.includes('queue'));
  assert.deepEqual(f.acknowledged.at(-1), { response_action: 'clear' });
  const g = await setup();
  await g.run('yeti_setup_submit', { view: { ...g.body().view, private_metadata: '0' } });
  assert.match(JSON.stringify(g.acknowledged.at(-1)), /reopen|Reopen/i);
  const h = await setup();
  h.deny();
  await h.run('yeti_setup_submit');
  assert.match(JSON.stringify(h.acknowledged.at(-1)), /admin access/);
});
test('field events are acknowledged without a refresh; buttons preserve submitted proposals on errors and Cancel carries view generation', async () => {
  const f = await setup();
  const b = f.body();
  await f.run('wizard-action', { body: { ...b, actions: [{ action_id: 'wizard_field_day' }] } });
  assert.deepEqual(f.calls, ['ack']);
  await f.run('wizard-action');
  assert.ok(f.calls.includes('change'));
  assert.match(JSON.stringify(f.updates), /F3 Nation App region/);
  f.failure('Region name is required.');
  await f.run('wizard-action', {
    body: {
      ...f.body(),
      view: {
        ...f.body().view,
        state: { values: { region_name: { value: { value: 'Proposal' } } } },
      },
    },
  });
  assert.doesNotMatch(JSON.stringify(f.updates.at(-1)), /Proposal/);
  await f.run('yeti_setup_submit:view_closed');
  const cancel = f.acknowledged.at(-1) as unknown[];
  assert.equal(cancel[1], f.draft._id);
  assert.equal(cancel[2], f.draft.version);
  assert.equal(cancel[3], 'VONE');
  await f.run('yeti_setup_submit:view_closed', {
    view: { ...f.body().view, private_metadata: 'bad' },
  });
  assert.ok(f.calls.includes('info'));
});
test('metadata rejects foreign routing hints and nonpositive generations', () => {
  const id = crypto.randomUUID();
  assert.deepEqual(readWizardMetadata(JSON.stringify({ id, version: 1 })), { id, version: 1 });
  for (const v of [
    'bad',
    '0',
    JSON.stringify({ id, version: 0 }),
    JSON.stringify({ id, version: 1, teamId: 'TFOREIGN' }),
  ])
    assert.throws(() => readWizardMetadata(v));
});
test('configuration worker commits before refreshing Slack and retries do not reapply saved settings', async () => {
  const f = await configurationRuntimeFixture();
  f.setDraft({
    route: { step: 'review', page: 0 },
    status: 'queued',
    operationKey: 'configuration-test',
  });
  const worker = registerConfigurationRuntime({
    ...f,
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
  } as never);
  const result = await worker(f.job() as never);
  assert.equal(result.status, 'succeeded');
  assert.ok(f.calls.indexOf('save') < f.calls.indexOf('publish'));
  assert.equal(f.draft.status, 'saved');
  assert.match(JSON.stringify(f.published), /Configuration saved/);
  await worker(f.job() as never);
  assert.equal(f.calls.filter((x) => x === 'save').length, 1);
  const g = await configurationRuntimeFixture();
  g.setDraft({
    route: { step: 'review', page: 0 },
    status: 'queued',
    operationKey: 'configuration-test',
  });
  g.remoteFail();
  const second = registerConfigurationRuntime({
    ...g,
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
  } as never);
  assert.equal((await second(g.job() as never)).status, 'succeeded');
  assert.equal(g.draft.status, 'saved');
});
test('worker surfaces deterministic and transient pre-commit failures as resumable drafts', async () => {
  const f = await configurationRuntimeFixture();
  f.setDraft({
    route: { step: 'review', page: 0 },
    status: 'queued',
    operationKey: 'configuration-test',
  });
  f.failure('SEASON_LOCKED');
  const worker = registerConfigurationRuntime({
    ...f,
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
  } as never);
  assert.equal((await worker(f.job() as never)).status, 'failed');
  assert.equal(f.draft.status, 'editing');
  assert.match(JSON.stringify(f.published), /locked season/i);
  const g = await configurationRuntimeFixture();
  g.setDraft({ status: 'queued', operationKey: 'configuration-test' });
  g.failure('NETWORK');
  const second = registerConfigurationRuntime({
    ...g,
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
  } as never);
  assert.equal((await second(g.job() as never)).status, 'failed');
  assert.equal(g.draft.status, 'editing');
  assert.match(g.draft.error ?? '', /draft was kept/);
  assert.equal((g.draft.error ?? '').includes('NETWORK'), false);
});

test('resumed editors reject recovery from unbound windows and expired forms show fresh-start guidance', async () => {
  const f = await setup();
  f.failure('DRAFT_VERSION_CONFLICT');
  f.setDraft({ viewId: 'VNEW', version: 9 });
  await f.run('wizard-action', {
    body: {
      ...f.body(),
      view: {
        ...f.body().view,
        id: 'VOLD',
        private_metadata: JSON.stringify({ id: f.draft._id, version: 1 }),
      },
    },
  });
  assert.equal(JSON.stringify(f.updates.at(-1)).includes('region_name'), false);
  const g = await setup();
  g.failure('DRAFT_EXPIRED');
  g.setDraft({ expiresAt: new Date(0) });
  await g.run('wizard-action');
  assert.match(JSON.stringify(g.updates.at(-1)), /expired/);
  assert.equal(JSON.stringify(g.updates.at(-1)).includes('region_name'), false);
});

test('worker returns a bounded retry outcome when authoritative context storage is unavailable', async () => {
  const f = await configurationRuntimeFixture();
  f.setDraft({ status: 'queued', operationKey: 'configuration-test' });
  f.contexts.resolveWorkspaceContext = async () => {
    throw new Error('DATABASE_UNAVAILABLE');
  };
  const worker = registerConfigurationRuntime({
    ...f,
    appId: 'AAPP',
    operations: { enqueue: async () => ({}) },
  } as never);
  assert.deepEqual(await worker(f.job() as never), {
    status: 'pending',
    resultCode: 'CONFIGURATION_RETRY',
    retryAfterMs: 1000,
  });
  assert.equal(f.draft.status, 'queued');
  assert.equal(f.calls.includes('save'), false);
  assert.equal(f.calls.includes('publish'), false);
});

test('AO list selector forwards its selected official draft AO to the editor', async () => {
  const f = await setup();
  const changes: unknown[][] = [];
  f.wizard.change = async (...args: unknown[]) => {
    changes.push(args);
    return f.draft;
  };
  await f.run('wizard-action', {
    body: {
      ...f.body(),
      actions: [{ action_id: 'wizard_edit_ao', selected_option: { value: 'draft-ao-id' } }],
    },
  });
  assert.equal(changes[0][4], 'edit_ao');
  assert.equal(changes[0][5], 'draft-ao-id');
});
