import assert from 'node:assert/strict';
import test from 'node:test';
import { isSlackWorkspaceAdmin } from '../../../src/modules/workspace-foundation/slack-roles.ts';

const user = {
  id: 'UADMIN',
  team_id: 'TONE',
  deleted: false,
  is_bot: false,
  is_app_user: false,
  is_admin: true,
};
test('local active workspace owners and admins inherit admin access', () => {
  assert.equal(isSlackWorkspaceAdmin({ ok: true, user }, 'TONE', 'UADMIN'), true);
  assert.equal(
    isSlackWorkspaceAdmin(
      { ok: true, user: { ...user, is_admin: false, is_owner: true } },
      'TONE',
      'UADMIN',
    ),
    true,
  );
  assert.equal(
    isSlackWorkspaceAdmin(
      { ok: true, user: { ...user, is_admin: false, is_primary_owner: true } },
      'TONE',
      'UADMIN',
    ),
    true,
  );
});
test('ordinary, missing, foreign, inactive and bot profiles cannot confer workspace admin privileges', () => {
  for (const response of [
    undefined,
    { ok: false, user },
    { ok: true, user: { ...user, is_admin: false } },
    { ok: true, user: { ...user, id: 'UOTHER' } },
    { ok: true, user: { ...user, team_id: 'TTWO' } },
    { ok: true, user: { ...user, deleted: true } },
    { ok: true, user: { ...user, deleted: undefined } },
    { ok: true, user: { ...user, is_bot: true } },
    { ok: true, user: { ...user, is_app_user: true } },
    { ok: true, user: { ...user, is_admin: 'true' } },
  ])
    assert.equal(isSlackWorkspaceAdmin(response, 'TONE', 'UADMIN'), false);
});
