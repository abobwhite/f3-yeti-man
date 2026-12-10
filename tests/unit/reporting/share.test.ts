import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Db } from 'mongodb';
import type { CompetitionPage } from '../../../src/modules/reporting/reports.ts';
import {
  confirmedSharedOrigin,
  createReportSharing,
} from '../../../src/modules/reporting/share.ts';
import type { WorkspaceContext } from '../../../src/modules/workspace-foundation/context.ts';
import type { Operation } from '../../../src/modules/workspace-foundation/operations.ts';

function fixture() {
  const regionId = randomUUID(),
    pageId = randomUUID();
  const c = {
    teamId: 'TONE',
    regionId,
    actorUserId: 'UA',
    installationId: 'TONE',
  } as WorkspaceContext;
  const intent = {
    _id: 'intent',
    teamId: 'TONE',
    regionId,
    actorUserId: 'UA',
    pageId,
    channelId: 'CAO',
    expiresAt: new Date(Date.now() + 60000),
  };
  const job = { _id: randomUUID(), teamId: 'TONE', regionId, payloadRef: 'intent' } as Operation;
  const page = {
    pageId,
    reportId: randomUUID(),
    query: { type: 'leaderboard' },
    context: {
      regionName: 'Region',
      timezone: 'UTC',
      season: {
        seasonId: randomUUID(),
        selector: 'test',
        label: 'Test',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        locked: false,
        version: 1,
        mutationFence: 0,
      },
      generatedAt: new Date(),
      generationId: 'legacy',
      policies: [],
      pending: false,
    },
    rows: [],
    start: 0,
    end: 0,
    total: 0,
    entryCount: 0,
    shareable: true,
    channelId: 'CAO',
  } as CompetitionPage;
  let raw: unknown = intent,
    wait = 0,
    canSend = true,
    access = true,
    postError: unknown,
    posts = 0,
    deferred = 0;
  const sharing = createReportSharing({
    db: { collection: () => ({ findOne: async () => raw }) } as unknown as Db,
    reports: { get: async () => page },
    resolve: async () => c,
    authorize: async () => {
      if (!access) throw new Error('ACCESS_DENIED');
    },
    operations: {
      enqueue: async () => {
        throw new Error('unused');
      },
      markSending: async () => canSend,
      reserveDeliverySlot: async () => wait,
      deferDeliverySlot: async () => {
        deferred++;
      },
    },
    post: async () => {
      posts++;
      if (postError) throw postError;
      return { ts: '123.0001' };
    },
  });
  return {
    sharing,
    job,
    page,
    c,
    missing() {
      raw = null;
    },
    wait() {
      wait = 5000;
    },
    loseLease() {
      canSend = false;
    },
    revoke() {
      access = false;
    },
    fail(error: unknown) {
      postError = error;
    },
    posts: () => posts,
    deferred: () => deferred,
  };
}
test('Share does not post expired, revoked, moved, unshareable or unleased pages', async () => {
  for (const deny of [
    (s: ReturnType<typeof fixture>) => s.missing(),
    (s: ReturnType<typeof fixture>) => s.revoke(),
    (s: ReturnType<typeof fixture>) => s.loseLease(),
    (s: ReturnType<typeof fixture>) => {
      s.page.channelId = 'COTHER';
    },
    (s: ReturnType<typeof fixture>) => {
      s.page.shareable = false;
    },
    (s: ReturnType<typeof fixture>) => {
      s.c.regionId = randomUUID();
    },
  ]) {
    const s = fixture();
    deny(s);
    assert.equal((await s.sharing.deliver(s.job)).status, 'failed');
    assert.equal(s.posts(), 0);
  }
});
test('Share defers safe slot/rate-limit waits but quarantines unknown post outcomes', async () => {
  const waiting = fixture();
  waiting.wait();
  assert.equal((await waiting.sharing.deliver(waiting.job)).status, 'pending');
  assert.equal(waiting.posts(), 0);
  const rate = fixture();
  rate.fail({ retryAfter: 2 });
  const retry = await rate.sharing.deliver(rate.job);
  assert.equal(retry.status, 'pending');
  assert.equal(rate.deferred(), 1);
  const unknown = fixture();
  unknown.fail(new Error('timeout'));
  assert.equal((await unknown.sharing.deliver(unknown.job)).status, 'uncertain');
  assert.equal(unknown.posts(), 1);
  const success = fixture();
  assert.equal((await success.sharing.deliver(success.job)).status, 'succeeded');
  assert.equal(success.posts(), 1);
});

test('public expansion requires a confirmed successful post and its exact timestamp', () => {
  for (const status of ['pending', 'leased', 'sending', 'uncertain', 'failed'] as const)
    assert.equal(confirmedSharedOrigin({ status, resultRef: '123.0001' }, '123.0001'), false);
  assert.equal(confirmedSharedOrigin(undefined, '123.0001'), false);
  assert.equal(confirmedSharedOrigin({ status: 'succeeded' }, '123.0001'), false);
  assert.equal(
    confirmedSharedOrigin({ status: 'succeeded', resultRef: '999.0001' }, '123.0001'),
    false,
  );
  assert.equal(
    confirmedSharedOrigin({ status: 'succeeded', resultRef: '123.0001' }, '123.0001'),
    true,
  );
});
