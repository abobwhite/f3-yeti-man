import assert from 'node:assert/strict';
import test from 'node:test';
import { setupHome } from '../../../src/modules/workspace-foundation/setup-home.ts';
import { setupRequiredMessage } from '../../../src/modules/workspace-foundation/setup-status.ts';

test('setup Home limits controls and private operation state to admins, including after setup', () => {
  const status = { ready: false, missingSettings: ['Competition start/end dates'] };
  assert.match(setupRequiredMessage(status), /Competition start\/end dates/);
  assert.equal(setupHome(status, false, 'Private pending operation').blocks.length, 2);
  assert.equal(setupHome(status, true).blocks.length, 3);
  assert.equal(
    setupHome({ ready: true, missingSettings: [], configurationRevision: 1 }, true).blocks.length,
    2,
  );
  assert.doesNotMatch(
    JSON.stringify(setupHome({ ready: true, missingSettings: [] }, true)),
    /Edit configuration|yeti_setup_open|yeti_setup_resume/,
  );
  assert.match(
    JSON.stringify(setupHome(status, true, 'Configuration save is pending.')),
    /pending/,
  );
});
