import assert from 'node:assert/strict';
import test from 'node:test';
import {
  homeResultBlocks,
  resultMayReplace,
} from '../../../src/modules/workspace-foundation/home-results.ts';

test('only a newer action replaces a result; dismissed and stale results never revive', () => {
  assert.equal(resultMayReplace(2, 3), false);
  assert.equal(resultMayReplace(3, 3), false);
  assert.equal(resultMayReplace(4, 3), true);
  const blocks = homeResultBlocks({
    id: 'result',
    message: 'Integrations saved.',
    status: 'success',
  });
  assert.match(JSON.stringify(blocks), /🟢 Success/);
  assert.match(JSON.stringify(blocks), /"text":"Clear"/);
  assert.doesNotMatch(JSON.stringify(blocks), /"type":"alert"/);
});
