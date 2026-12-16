import assert from 'node:assert/strict';
import test from 'node:test';
import {
  regionalConnectionNotice,
  regionConnectionView,
} from '../../../src/modules/workspace-foundation/region-connection-view.ts';

test('regional connection form carries only version/region/operation metadata, with no saved key or initial key value', () => {
  const view = regionConnectionView({ version: 2, f3NationRegionId: 10 }, 'operation');
  assert.deepEqual(JSON.parse(view.private_metadata ?? ''), {
    version: 2,
    regionId: 10,
    operationId: 'operation',
  });
  const blocks = view.blocks as unknown as {
    type: string;
    element?: { action_id?: string; initial_value?: string };
  }[];
  const input = blocks.find((b) => b.element?.action_id === 'regional_key');
  assert.ok(input);
  assert.equal(input.element?.initial_value, undefined);
  assert.ok(!JSON.stringify(view).includes('ciphertext'));
  assert.equal(view.submit?.text, 'Save connection');
});
test('credential failures are specific and never echo raw upstream errors', () => {
  assert.match(regionalConnectionNotice(Error('REGION_ALREADY_CLAIMED')), /another workspace/);
  assert.match(regionalConnectionNotice(Error('REGIONAL_KEY_EDITOR_REQUIRED')), /edit access/);
  assert.ok(!regionalConnectionNotice(Error('private token=secret')).includes('secret'));
});
