import assert from 'node:assert/strict';
import test from 'node:test';
import { privateReceiptContent } from '../../../src/modules/entry-capture/private-receipts.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('private receipts distinguish queued, committed publication pending, success and retained rejection', () => {
  const f = manualFixture();
  assert.equal(privateReceiptContent({ ...f.draft, status: 'queued' }), undefined);
  const failed = privateReceiptContent({ ...f.draft, errorCode: 'SEASON_LOCKED' });
  assert.ok(failed?.complete);
  assert.match(failed.text, /not saved|not committed/i);
  assert.match(JSON.stringify(failed.blocks), new RegExp(f.draft._id));
  const saved = { ...f.draft, status: 'saved' as const, receiptEntryId: f.draft._id };
  const pending = privateReceiptContent(saved, { text: 'Saved; message update pending.' });
  assert.equal(pending?.complete, false);
  assert.match(pending.text, /committed/i);
  const done = privateReceiptContent(saved, {
    text: 'Saved. <slack://channel?team=TONE&id=CMOVED&message=123.456|View entry>',
  });
  assert.equal(done?.complete, true);
  assert.match(done.text, /CMOVED/);
  assert.equal(privateReceiptContent({ ...f.draft, status: 'cancelled' }), undefined);
});

test('receipt delivery resumes pending publication, never sends to an origin channel and quarantines unknown sends', async () => {
  const { createPrivateReceiptDelivery } = await import(
    '../../../src/modules/entry-capture/private-receipts.ts'
  );
  const f = manualFixture();
  let row = {
    _id: 'op',
    operationKey: 'op',
    draftId: f.draft._id,
    teamId: 'TONE',
    regionId: f.config.regionId,
    actorUserId: 'UPAX',
    status: 'pending',
  };
  const sends: unknown[] = [];
  const finishes: { status: string; channel?: string; ts?: string }[] = [];
  let pending = true,
    fail = false,
    authorized = true;
  const worker = createPrivateReceiptDelivery({
    repository: {
      async defer() {},
      async next() {
        return row;
      },
      async claim() {
        return row;
      },
      async sending() {
        return true;
      },
      async finish(
        _c: unknown,
        _r: unknown,
        outcome: { status: string; channel?: string; ts?: string },
      ) {
        finishes.push(outcome);
        row = { ...row, ...outcome };
        return true;
      },
    },
    async resolve() {
      if (!authorized) throw Error('DENIED');
      return { teamId: row.teamId, regionId: row.regionId, actorUserId: row.actorUserId };
    },
    async load() {
      return { ...f.draft, status: 'saved', operationKey: 'op', receiptEntryId: f.draft._id };
    },
    async authorize() {},
    async reserve() {
      return 0;
    },
    async confirmation() {
      return {
        text: pending ? 'Saved; summary pending.' : 'Saved. <slack://channel?id=CMOVED|View entry>',
      };
    },
    async post(_c: unknown, user: string, text: string) {
      sends.push({ user, text });
      if (fail) throw Error('socket lost');
      return { channel: 'DPRIVATE', ts: '1.2' };
    },
    async update(_c: unknown, ref: unknown, text: string) {
      sends.push({ ref, text });
    },
  } as never);
  await worker.runOnce();
  assert.equal(finishes.at(-1)?.status, 'pending');
  assert.match(JSON.stringify(sends), /UPAX/);
  pending = false;
  await worker.runOnce();
  assert.equal(finishes.at(-1)?.status, 'delivered');
  assert.match(JSON.stringify(sends.at(-1)), /CMOVED/);
  assert.match(JSON.stringify(sends.at(-1)), /DPRIVATE/);
  row = { ...row, channel: undefined, ts: undefined } as typeof row;
  fail = true;
  await worker.runOnce();
  assert.equal(finishes.at(-1)?.status, 'uncertain');
  authorized = false;
  const count = sends.length;
  await worker.runOnce();
  assert.equal(sends.length, count);
});

test('receipt retries preserve slow saves, authorization, rate limits, and superseded operation boundaries', async () => {
  const { createPrivateReceiptDelivery } = await import(
    '../../../src/modules/entry-capture/private-receipts.ts'
  );
  const f = manualFixture();
  const row = {
    _id: 'op',
    operationKey: 'op',
    draftId: f.draft._id,
    teamId: f.draft.teamId,
    regionId: f.draft.regionId,
    actorUserId: f.draft.actorUserId,
  };
  const context = { teamId: row.teamId, regionId: row.regionId, actorUserId: row.actorUserId };
  let draft = {
    ...f.draft,
    status: 'queued' as 'queued' | 'saved',
    operationKey: 'op',
    receiptEntryId: f.draft._id,
  };
  let deny = false,
    spacing = 0,
    canSend = true,
    claimed = true,
    candidate = true;
  let error: unknown;
  const outcomes: { status: string; delayMs?: number }[] = [];
  let posts = 0,
    deferred = 0;
  const worker = createPrivateReceiptDelivery({
    repository: {
      async next() {
        return candidate ? row : null;
      },
      async claim() {
        return claimed ? row : null;
      },
      async defer() {
        deferred++;
      },
      async sending() {
        return canSend;
      },
      async finish(_c: unknown, _r: unknown, outcome: { status: string; delayMs?: number }) {
        outcomes.push(outcome);
        return true;
      },
    },
    async resolve() {
      return deny ? { ...context, regionId: 'foreign' } : context;
    },
    async load() {
      return draft;
    },
    async authorize() {
      if (deny) throw Error('DENIED');
    },
    async reserve() {
      return spacing;
    },
    async confirmation() {
      return { text: 'Saved.' };
    },
    async post() {
      posts++;
      if (error) throw error;
      return { channel: 'DPRIVATE', ts: '1.2' };
    },
    async update() {},
  } as never);
  await worker.runOnce();
  assert.equal(outcomes.at(-1)?.status, 'pending');
  assert.equal(posts, 0);
  draft = { ...draft, status: 'saved' };
  spacing = 2100;
  await worker.runOnce();
  assert.equal(outcomes.at(-1)?.delayMs, 2100);
  assert.equal(posts, 0);
  spacing = 0;
  canSend = false;
  await worker.runOnce();
  assert.equal(posts, 0);
  canSend = true;
  error = { retryAfter: 10 };
  await worker.runOnce();
  assert.deepEqual(outcomes.at(-1), { status: 'pending', delayMs: 10_000 });
  error = { code: 'slack_webapi_platform_error', data: { error: 'channel_not_found' } };
  await worker.runOnce();
  assert.equal(outcomes.at(-1)?.status, 'pending');
  deny = true;
  await worker.runOnce();
  assert.equal(deferred, 1);
  deny = false;
  draft = { ...draft, operationKey: 'newer-op' };
  const before = posts;
  await worker.runOnce();
  assert.equal(outcomes.at(-1)?.status, 'delivered');
  assert.equal(posts, before);
  claimed = false;
  await worker.runOnce();
  assert.equal(posts, before);
  candidate = false;
  await worker.runOnce();
  assert.equal(posts, before);
});

test('rejection receipts offer a concise direct Resume draft action without command copying', () => {
  const f = manualFixture();
  const message = privateReceiptContent({
    ...f.draft,
    errorCode: `ENTRY_ALREADY_EXISTS:${f.draft._id}`,
  });
  assert.ok(message);
  assert.ok(message.text.length < 200);
  assert.doesNotMatch(message.text, /\/yeti|[0-9a-f]{8}-[0-9a-f-]{27}/);
  const action = message.blocks
    .flatMap((block) => ('elements' in block ? block.elements : []))
    .find((element) => element.action_id === 'yeti_entry_resume');
  assert.ok(action);
  assert.equal(action.text.text, 'Resume draft');
  assert.equal(action.value, f.draft._id);
});
