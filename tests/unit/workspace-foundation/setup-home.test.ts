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

test('backfill status appears with Home notices and its history stays admin-only', () => {
  const status = { ready: true, missingSettings: [] };
  const block = {
    type: 'section',
    text: { type: 'plain_text', text: 'Season import in progress' },
  } as const;
  const history = {
    type: 'section',
    text: { type: 'plain_text', text: 'Backfill results' },
  } as const;
  const admin = setupHome(status, true, 'Setup saved', undefined, [], undefined, {
    blocks: [block],
  });
  assert.ok(admin.blocks.indexOf(block) > 0);
  const headerIndex = admin.blocks.findIndex((item) => item.type === 'header');
  assert.ok(admin.blocks.indexOf(block) < headerIndex);
  assert.ok(
    setupHome(status, true, undefined, undefined, [], undefined, { history }).blocks.includes(
      history,
    ),
  );
  const member = setupHome(status, false, undefined, undefined, [], undefined, {
    blocks: [block],
    history,
  });
  assert.ok(!member.blocks.includes(block) && !member.blocks.includes(history));
});
