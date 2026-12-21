import assert from 'node:assert/strict';
import test from 'node:test';
import { wizardNotice } from '../../../src/modules/workspace-foundation/configuration-wizard/errors.ts';
import {
  regionKeyInput,
  submittedRegionKey,
} from '../../../src/modules/workspace-foundation/region-connection-view.ts';

test('first setup requires a key, while editing can leave the replacement field empty', () => {
  assert.equal(regionKeyInput(false).optional, false);
  const replacement = regionKeyInput(true);
  assert.equal(replacement.optional, true);
  assert.ok(!JSON.stringify(replacement).includes('initial_value'));
  assert.equal(submittedRegionKey({ wizard_regional_key: { value: { value: null } } }), undefined);
  assert.equal(
    submittedRegionKey({ wizard_regional_key: { value: { value: '  example  ' } } }),
    'example',
  );
  assert.throws(() =>
    submittedRegionKey({ wizard_regional_key: { value: { value: 'a'.repeat(3001) } } }),
  );
});
test('credential failures are specific and never echo raw upstream errors', () => {
  assert.match(wizardNotice(Error('REGION_ALREADY_CLAIMED')), /another workspace/);
  assert.match(wizardNotice(Error('REGIONAL_KEY_EDITOR_REQUIRED')), /edit access/);
  assert.ok(!wizardNotice(Error('private token=secret')).includes('secret'));
});
