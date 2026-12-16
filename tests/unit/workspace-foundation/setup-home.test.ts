import assert from 'node:assert/strict';
import test from 'node:test';
import { setupHome } from '../../../src/modules/workspace-foundation/setup-home.ts';
import { setupRequiredMessage } from '../../../src/modules/workspace-foundation/setup-status.ts';

test('setup Home limits configuration and private state to admins while offering downrange entry creation to configured members', () => {
  const status = { ready: false, missingSettings: ['Competition start/end dates'] };
  assert.match(setupRequiredMessage(status), /Competition start\/end dates/);
  assert.equal(setupHome(status, false, 'Private pending operation').blocks.length, 2);
  assert.equal(setupHome(status, true).blocks.length, 3);
  const member = JSON.stringify(
    setupHome({ ready: true, missingSettings: [] }, false, 'Private pending operation'),
  );
  assert.match(member, /yeti_downrange_add/);
  assert.doesNotMatch(member, /yeti_setup_open|yeti_setup_resume|Private pending operation/);
  assert.doesNotMatch(
    JSON.stringify(setupHome({ ready: true, missingSettings: [] }, true)),
    /Edit configuration|yeti_setup_open|yeti_setup_resume/,
  );
  assert.match(
    JSON.stringify(setupHome(status, true, 'Configuration save is pending.')),
    /pending/,
  );
});

test('configured Home omits the setup-confirmed filler and duplicate scoring entrypoint', async () => {
  const { settingsHomeBlocks } = await import(
    '../../../src/modules/workspace-foundation/settings-home.ts'
  );
  const blocks = settingsHomeBlocks(
    {
      regionName: 'Example',
      timezone: 'UTC',
      aos: [],
      automaticBackblastRepliesEnabled: false,
    } as never,
    [],
  );
  const home = setupHome({ ready: true, missingSettings: [] }, true, undefined, undefined, blocks);
  assert.doesNotMatch(
    JSON.stringify(home),
    /Competition setup is confirmed|Temperature ranges|yeti_settings_scoring/,
  );
  assert.match(JSON.stringify(home), /yeti_settings_region/);
});
