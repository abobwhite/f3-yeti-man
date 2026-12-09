import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { ModalView } from '@slack/types';
import type { NationEditRequest } from '../../../src/modules/entry-capture/nation-edit-repository.ts';
import { nationConfirmationView } from '../../../src/modules/entry-capture/nation-edit-views.ts';
import { createNationSaveController } from '../../../src/modules/entry-capture/nation-save-controller.ts';

const delay = (ms = 1) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await delay();
  assert.ok(predicate());
}
function setup(acknowledgementMs = 1000) {
  const context = { teamId: 'TONE', regionId: randomUUID(), actorUserId: 'UONE' };
  const request = {
    operationId: randomUUID(),
    target: { kind: 'source', channelId: 'CAO', messageTs: '1.1', version: 1 },
    configurationRevision: 1,
    eventInstanceId: 30,
    entryVersion: 0,
    factFingerprint: 'a'.repeat(64),
    weatherFingerprint: 'b'.repeat(64),
    temperatureF: 25,
  };
  let row = { ...request, status: 'pending', remoteStarted: false, remoteComplete: false };
  const preview = {
    request: { ...request, operationId: randomUUID() },
    workout: {
      base: {
        aoName: 'AO',
        localDate: '2026-12-02',
        localStartTime: '05:30',
        timezone: 'UTC',
        source: { channelId: 'CAO' },
      },
      weather: { status: 'review' },
    },
    impact: { temperatureF: 25, scoringTemperatureF: 25, paxUserIds: ['UPAX'], pointsPerPax: 1 },
  };
  const updates: ModalView[] = [],
    acknowledgements: { response_action: string; view?: ModalView }[] = [],
    submissions: NationEditRequest[] = [],
    recoveries: boolean[] = [];
  let finishOnKick = true,
    errors = 0;
  const edits = {
    async submit(_c, input) {
      submissions.push(input);
      row = { ...row, ...input, status: 'pending' };
      return structuredClone(row);
    },
    async runOnce() {
      if (finishOnKick) row.status = 'succeeded';
    },
    async observeResult() {
      return structuredClone(row);
    },
    async result(_c, _id, recover = false) {
      recoveries.push(recover);
      if (recover) row.status = 'pending';
      return structuredClone(row);
    },
    async refreshTarget() {
      return request.target;
    },
    async preview() {
      return preview;
    },
  };
  const options = {
    edits,
    resolve: async () => context,
    async update(_team, _view, view) {
      updates.push(view);
    },
    onError() {
      errors++;
    },
    acknowledgementMs,
    pollMs: 1,
    watchMs: 500,
  };
  const controller = createNationSaveController(options as never);
  const view = nationConfirmationView('UONE', preview as never);
  const args = {
    teamId: 'TONE',
    userId: 'UONE',
    viewId: 'VONE',
    view,
    intent: { kind: 'save', request },
    async ack(value) {
      acknowledgements.push(value);
    },
  };
  return {
    controller,
    args,
    options,
    context,
    request,
    preview,
    updates,
    acknowledgements,
    submissions,
    recoveries,
    row: () => row,
    setRow(value) {
      row = { ...row, ...value };
    },
    slow() {
      finishOnKick = false;
    },
    errors: () => errors,
  };
}
test('a fast confirmed save closes the modal in its submission response', async () => {
  const f = setup();
  await f.controller.submit(f.args as never);
  assert.deepEqual(f.acknowledgements, [{ response_action: 'clear' }]);
  assert.equal(f.submissions.length, 1);
  assert.equal(f.updates.length, 0);
});
test('a slow save acknowledges with no Check button and automatically displays Done after confirmation', async () => {
  const f = setup(1);
  f.slow();
  await f.controller.submit(f.args as never);
  assert.equal(f.acknowledgements[0].response_action, 'update');
  assert.doesNotMatch(JSON.stringify(f.acknowledgements), /Check result/);
  f.setRow({ status: 'succeeded' });
  await until(() => f.updates.length === 1);
  assert.equal(f.updates[0].close?.text, 'Done');
  f.controller.stop();
});
test('closing or reusing a pending modal prevents an old save from updating its new contents', async () => {
  const f = setup(1);
  f.slow();
  await f.controller.submit(f.args as never);
  f.controller.close('VONE');
  f.setRow({ status: 'succeeded' });
  await delay(10);
  assert.equal(f.updates.length, 0);
  await f.controller.submit(f.args as never);
  f.controller.stop();
  f.setRow({ status: 'succeeded' });
  await delay(10);
  assert.equal(f.updates.length, 0);
});
test('a known rejected save retries with a new reviewed operation and closes after success', async () => {
  const f = setup();
  f.setRow({ status: 'review', resultCode: 'NATION_WRITE_AUTHORIZATION_DENIED' });
  await f.controller.submit({
    ...f.args,
    intent: { kind: 'retry', operationId: f.request.operationId },
  } as never);
  assert.equal(f.submissions.length, 1);
  assert.notEqual(f.submissions[0].operationId, f.request.operationId);
  assert.equal(f.acknowledgements[0].response_action, 'clear');
});
test('changed scoring facts require a new impact review before a retry can submit', async () => {
  const f = setup();
  f.setRow({ status: 'review' });
  f.preview.request.factFingerprint = 'c'.repeat(64);
  await f.controller.submit({
    ...f.args,
    intent: { kind: 'retry', operationId: f.request.operationId },
  } as never);
  assert.equal(f.submissions.length, 0);
  assert.equal(f.acknowledgements[0].response_action, 'update');
  assert.equal(JSON.parse(String(f.acknowledgements[0].view?.private_metadata)).phase, 'confirm');
});
test('uncertain remote writes retry confirmation of the same operation without submitting another write', async () => {
  const f = setup();
  f.setRow({ status: 'uncertain', remoteStarted: true });
  await f.controller.submit({
    ...f.args,
    intent: { kind: 'retry', operationId: f.request.operationId },
  } as never);
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.recoveries, [false, true]);
  assert.equal(f.acknowledgements[0].response_action, 'clear');
});
test('fast failures remain in the editor with the Save control and safe specific errors', async () => {
  const f = setup();
  f.options.resolve = async () => {
    throw new Error('NATION_IDENTITY_LOOKUP_FAILED');
  };
  const controller = createNationSaveController(f.options as never);
  await controller.submit(f.args as never);
  const view = f.acknowledgements[0].view;
  assert.ok(view);
  assert.match(JSON.stringify(view), /look up.*F3 Nation App identity/);
  assert.equal(view.submit.text, 'Save changes');
  assert.equal(f.submissions.length, 0);
});
test('an already successful operation closes immediately and reopened pending results update themselves', async () => {
  const f = setup();
  f.setRow({ status: 'succeeded' });
  await f.controller.submit({
    ...f.args,
    intent: { kind: 'retry', operationId: f.request.operationId },
  } as never);
  assert.equal(f.submissions.length, 0);
  assert.equal(f.acknowledgements[0].response_action, 'clear');
  f.slow();
  f.setRow({ status: 'pending' });
  f.controller.follow(f.context as never, f.row() as never, 'VRESUME');
  f.setRow({ status: 'succeeded' });
  await until(() => f.updates.at(-1)?.close?.text === 'Done');
  assert.equal(f.updates.length, 2);
  f.controller.stop();
});

test('a late Slack acknowledgement cannot overwrite the automatic result because updates target its unique saving view', async () => {
  const f = setup(1);
  f.slow();
  let visibleId: string | undefined,
    attempts = 0;
  f.options.update = async (_team, reference, view) => {
    attempts++;
    assert.ok(
      reference.externalId,
      'result delivery must target the saving generation, not an unguarded view ID',
    );
    if (!visibleId) {
      visibleId = f.acknowledgements[0].view?.external_id;
      throw Object.assign(new Error('not found before Slack applies the acknowledgement'), {
        data: { error: 'not_found' },
      });
    }
    assert.equal(reference.externalId, visibleId);
    assert.notEqual(view.external_id, visibleId);
    f.updates.push(view);
  };
  const controller = createNationSaveController(f.options as never);
  await controller.submit(f.args as never);
  assert.ok(f.acknowledgements[0].view?.external_id);
  f.setRow({ status: 'succeeded' });
  await until(() => f.updates.length === 1);
  assert.equal(attempts, 2);
  assert.equal(f.updates[0].close?.text, 'Done');
  controller.stop();
});
