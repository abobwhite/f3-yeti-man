import assert from 'node:assert/strict';
import test from 'node:test';
import { acknowledgeAutomationSave } from '../../../src/modules/reporting/automation-save-controller.ts';
import { automationStatusView } from '../../../src/modules/reporting/automation-views.ts';

test('fast saves close and fast failures retain an error modal without requiring preview', async () => {
  const replies: unknown[] = [];
  let notifications = 0;
  const ack = async (response: unknown) => {
    replies.push(response);
  };
  const notify = async () => {
    notifications++;
  };
  const onError = () => {
    assert.fail('unexpected notification failure');
  };
  await acknowledgeAutomationSave(Promise.resolve({ notify }), ack, onError, 20);
  assert.deepEqual(replies.pop(), { response_action: 'clear' });
  const view = automationStatusView('Unable to save.', 'error');
  await acknowledgeAutomationSave(Promise.resolve({ view, notify }), ack, onError, 20);
  assert.deepEqual(replies.pop(), { response_action: 'update', view });
  assert.equal(notifications, 0);
});

test('slow saves close within the budget and publish the eventual outcome without updating a closed modal', async () => {
  for (const failed of [false, true]) {
    const replies: unknown[] = [];
    let release: (outcome: {
      view?: ReturnType<typeof automationStatusView>;
      notify(): Promise<void>;
    }) => void = () => assert.fail('work not initialized');
    const work = new Promise<Parameters<typeof release>[0]>((resolve) => {
      release = resolve;
    });
    let notified: () => void = () => assert.fail('notification not initialized');
    const notification = new Promise<void>((resolve) => {
      notified = resolve;
    });
    await acknowledgeAutomationSave(
      work,
      async (response) => {
        replies.push(response);
      },
      () => assert.fail('unexpected failure'),
      5,
    );
    assert.deepEqual(replies, [{ response_action: 'clear' }]);
    release({
      ...(failed ? { view: automationStatusView('Unable to save.', 'error') } : {}),
      async notify() {
        notified();
      },
    });
    await notification;
    assert.equal(replies.length, 1);
  }
});

test('unexpected work and late notification failures are contained without missing the acknowledgment', async () => {
  const replies: unknown[] = [];
  let errors = 0;
  await acknowledgeAutomationSave(
    Promise.reject(new Error('private provider detail')),
    async (response) => {
      replies.push(response);
    },
    () => {
      errors++;
    },
    10,
  );
  assert.equal(errors, 1);
  assert.match(JSON.stringify(replies), /save result could not be confirmed/);
  assert.doesNotMatch(JSON.stringify(replies), /private provider detail/);
  let release: (outcome: { notify(): Promise<void> }) => void = () =>
    assert.fail('not initialized');
  const work = new Promise<{ notify(): Promise<void> }>((resolve) => {
    release = resolve;
  });
  let reported: () => void = () => assert.fail('not initialized');
  const failed = new Promise<void>((resolve) => {
    reported = resolve;
  });
  await acknowledgeAutomationSave(work, async () => {}, reported, 5);
  release({
    async notify() {
      throw new Error('delivery failure');
    },
  });
  await failed;
});
