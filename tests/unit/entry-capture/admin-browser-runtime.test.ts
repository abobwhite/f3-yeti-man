import assert from 'node:assert/strict';
import test from 'node:test';
import { registerAdminBrowser } from '../../../src/modules/entry-capture/admin-browser.ts';
import type { WorkspaceContext } from '../../../src/modules/workspace-foundation/context.ts';
import type { Operation } from '../../../src/modules/workspace-foundation/operations.ts';

test('lifecycle feedback retains original action ordering, marks failures clearly and retries transient work without a false result', async () => {
  type Options = Parameters<typeof registerAdminBrowser>[0];
  const c: WorkspaceContext = {
    teamId: 'TONE',
    regionId: crypto.randomUUID(),
    actorUserId: 'UADMIN',
    installationId: 'TONE',
  };
  const request = {
    _id: crypto.randomUUID(),
    ...c,
    entryId: crypto.randomUUID(),
    action: 'archive' as const,
    expectedVersion: 1,
    reason: 'Mistake',
    operationKey: 'life',
    createdAt: new Date('2026-12-10T10:00Z'),
  };
  for (const mode of ['success', 'locked', 'transient']) {
    const notices: { message?: string; action?: { id: string; startedAt: Date } }[] = [];
    const worker = registerAdminBrowser({
      app: {
        action() {},
        options() {},
        view() {},
        logger: { info() {} },
      } as unknown as Options['app'],
      ledger: {
        request: async () => request,
        transition: async () => {
          if (mode !== 'success') throw new Error(mode === 'locked' ? 'SEASON_LOCKED' : 'NETWORK');
          return {};
        },
      } as unknown as Options['ledger'],
      states: {} as Options['states'],
      capture: {} as Options['capture'],
      resolve: async () => c,
      requireAdmin: async () => {},
      openNation: async () => {},
      enqueue: async () => ({}) as Operation,
      labels: async () => [],
      publish: async (_context, outcome) => {
        if (outcome) notices.push(outcome);
      },
    });
    const result = await worker({
      teamId: c.teamId,
      regionId: c.regionId,
      payloadRef: request._id,
      operationKey: request.operationKey,
    } as Operation);
    assert.equal(
      result.status,
      mode === 'success' ? 'succeeded' : mode === 'locked' ? 'failed' : 'pending',
    );
    if (mode === 'transient') assert.equal(notices.length, 0);
    else {
      assert.deepEqual(notices[0].action, { id: request._id, startedAt: request.createdAt });
      assert.match(notices[0].message ?? '', mode === 'success' ? /Entry archived/ : /failed/i);
    }
  }
});
