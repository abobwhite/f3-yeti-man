import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertRegionConnectionChange,
  verifyRegionEditor,
} from '../../../src/modules/workspace-foundation/f3-nation/region-connection-rules.ts';

const orgs = new Map([
  [10, { id: 10, parentId: 2, orgType: 'region', isActive: true }],
  [2, { id: 2, parentId: 1, orgType: 'area', isActive: true }],
  [1, { id: 1, parentId: null, orgType: 'nation', isActive: true }],
]);
function api(roles: { id: number; roles: string[] }[], unavailable = false) {
  return {
    async get(path: string) {
      if (unavailable) throw Error('private upstream credential');
      if (path === '/v1/org/mine') return { orgs: roles };
      return { org: orgs.get(Number(path.split('/').at(-1))) };
    },
  };
}
test('regional credentials require actual key editor grants on the selected region or an ancestor', async () => {
  for (const id of [10, 2, 1])
    await assert.doesNotReject(verifyRegionEditor(api([{ id, roles: ['editor'] }]), 10));
  await assert.doesNotReject(verifyRegionEditor(api([{ id: 10, roles: ['admin'] }]), 10));
  for (const grants of [
    [],
    [{ id: 10, roles: ['pax'] }],
    [{ id: 99, roles: ['admin'] }],
    [{ id: 20, roles: ['editor'] }],
  ])
    await assert.rejects(verifyRegionEditor(api(grants), 10), /REGIONAL_KEY_EDITOR_REQUIRED/);
});
test('credential validation fails closed for malformed, inactive, cyclic or unavailable upstream evidence', async () => {
  await assert.rejects(verifyRegionEditor(api([], true), 10), /REGIONAL_KEY_UNAVAILABLE/);
  await assert.rejects(
    verifyRegionEditor({ get: async () => ({}) }, 10),
    /REGIONAL_KEY_INVALID_RESPONSE/,
  );
  const bad = api([{ id: 1, roles: ['editor'] }]);
  for (const replacement of [
    { id: 10, parentId: 10, orgType: 'region', isActive: true },
    { id: 10, parentId: 1, orgType: 'region', isActive: false },
  ]) {
    await assert.rejects(
      verifyRegionEditor(
        { get: async (p) => (p === '/v1/org/id/10' ? { org: replacement } : bad.get(p)) },
        10,
      ),
      /REGIONAL_KEY_INVALID_RESPONSE/,
    );
  }
});

test('connection changes preserve region identity and require the reviewed credential version', () => {
  assert.doesNotThrow(() => assertRegionConnectionChange(null, 10, 0));
  assert.doesNotThrow(() =>
    assertRegionConnectionChange({ f3NationRegionId: 10, version: 2 }, 10, 2, 10),
  );
  assert.throws(() => assertRegionConnectionChange(null, 10, 1), /REGIONAL_CONNECTION_CHANGED/);
  assert.throws(
    () => assertRegionConnectionChange({ f3NationRegionId: 10, version: 2 }, 10, 1),
    /REGIONAL_CONNECTION_CHANGED/,
  );
  assert.throws(
    () => assertRegionConnectionChange({ f3NationRegionId: 10, version: 2 }, 11, 2),
    /REGION_RELINK_FORBIDDEN/,
  );
  assert.throws(() => assertRegionConnectionChange(null, 10, 0, 11), /REGION_RELINK_FORBIDDEN/);
});
