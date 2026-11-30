import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutomaticReplyDispatcher } from '../../../src/modules/workspace-foundation/automatic-replies.ts';
import { configurationRuntimeFixture } from '../../fixtures/configuration-runtime.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('dispatch fails closed before initiation and never retries a remote call after uncertain commit', async () => {
  const { context } = await configurationRuntimeFixture();
  const config = { ...manualFixture().config, automaticBackblastRepliesEnabled: true };
  let active = false,
    commitFailure = false,
    fenceFailure = false,
    calls = 0,
    ended = 0;
  const session = {
    startTransaction: () => {
      active = true;
    },
    commitTransaction: async () => {
      if (commitFailure) throw new Error('COMMIT_UNKNOWN');
      active = false;
    },
    abortTransaction: async () => {
      active = false;
    },
    inTransaction: () => active,
    endSession: async () => {
      ended++;
    },
  };
  let current: typeof config | undefined = config;
  const dispatcher = createAutomaticReplyDispatcher({
    client: { startSession: () => session } as never,
    configuration: {
      rawConfiguration: async () => current,
      assertConfigured: async () => {
        if (fenceFailure) throw new Error('CONFIGURATION_REVISION_CONFLICT');
        return config;
      },
    },
  });
  const send = async () => {
    calls++;
    return 'sent';
  };
  fenceFailure = true;
  await assert.rejects(dispatcher.dispatch(context, 1, send), /CONFIGURATION_REVISION_CONFLICT/);
  assert.equal(calls, 0);
  assert.equal(active, false);
  fenceFailure = false;
  commitFailure = true;
  await assert.rejects(dispatcher.dispatch(context, 1, send), /AUTOMATIC_REPLY_OUTCOME_UNCERTAIN/);
  assert.equal(calls, 1);
  assert.equal(active, false);
  current = undefined;
  assert.deepEqual(await dispatcher.dispatch(context, 1, send), { status: 'suppressed' });
  assert.equal(calls, 1);
  assert.equal(ended, 3);
  await assert.rejects(dispatcher.dispatch({ ...context }, 1, send), /foundation-validated/);
  assert.equal(ended, 3);
});
