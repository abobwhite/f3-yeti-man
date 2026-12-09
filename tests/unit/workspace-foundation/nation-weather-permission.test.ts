import assert from 'node:assert/strict';
import test from 'node:test';
import { requireNationWeatherEditor } from '../../../src/modules/workspace-foundation/f3-nation/weather-permission.ts';

test('Nation weather authorization uses exact Slack links and current event-org or ancestor editor roles', async () => {
  for (const orgId of [20, 10, 1]) {
    const api = {
      async get(path: string) {
        if (path.startsWith('/v1/slack/')) return { userId: 7 };
        if (path.startsWith('/v1/user/'))
          return { user: { id: 7, roles: [{ orgId, roleName: 'editor' }] } };
        return { org: { id: 10, parentId: 1 } };
      },
    };
    assert.equal(
      await requireNationWeatherEditor(
        api,
        { teamId: 'TONE', userId: 'UONE' },
        { orgId: 20, regionId: 10 },
      ),
      7,
    );
  }
});
test('foreign roles, mismatched users, missing links and cyclic hierarchies fail closed', async () => {
  for (const kind of ['foreign', 'mismatch', 'no-link', 'cycle']) {
    const api = {
      async get(path: string) {
        if (path.startsWith('/v1/slack/')) return { userId: kind === 'no-link' ? null : 7 };
        if (path.startsWith('/v1/user/'))
          return {
            user: { id: kind === 'mismatch' ? 8 : 7, roles: [{ orgId: 99, roleName: 'admin' }] },
          };
        return { org: { id: 10, parentId: kind === 'cycle' ? 10 : null } };
      },
    };
    await assert.rejects(
      requireNationWeatherEditor(
        api,
        { teamId: 'TONE', userId: 'UONE' },
        { orgId: 20, regionId: 10 },
      ),
    );
  }
});
