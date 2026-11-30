import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertAdminDraftEditable,
  validateAdminUserIds,
} from '../../../src/modules/workspace-foundation/admin-settings.ts';

test('admin proposals require at least one unique local Slack user identifier', () => {
  assert.deepEqual(validateAdminUserIds(['UADMIN', 'UOTHER']), ['UADMIN', 'UOTHER']);
  assert.throws(() => validateAdminUserIds([]), /FINAL_ADMIN_REQUIRED/);
  assert.throws(() => validateAdminUserIds(['UADMIN', 'UADMIN']), /DUPLICATE_ADMIN/);
  assert.throws(() => validateAdminUserIds(['bad']));
});

test('admin draft expiry is inclusive and a closed draft never becomes editable again', () => {
  const draft = {
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: crypto.randomUUID(),
    actorUserId: 'UADMIN',
    expectedRevision: 0,
    adminUserIds: ['UADMIN'],
    status: 'editing' as const,
    expiresAt: new Date('2026-11-30T12:00:00Z'),
  };
  assert.doesNotThrow(() => assertAdminDraftEditable(draft, new Date('2026-11-30T11:59:59.999Z')));
  assert.throws(() => assertAdminDraftEditable(draft, draft.expiresAt), /ADMIN_DRAFT_EXPIRED/);
  assert.throws(
    () => assertAdminDraftEditable({ ...draft, status: 'saved' }, new Date(0)),
    /ADMIN_DRAFT_CLOSED/,
  );
  assert.throws(
    () => assertAdminDraftEditable({ ...draft, status: 'cancelled' }, new Date(0)),
    /ADMIN_DRAFT_CLOSED/,
  );
});
