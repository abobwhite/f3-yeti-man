import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { verifySignedSlackRequest } from '../../../src/modules/workspace-foundation/ingress.ts';

test('authenticated options reads may repeat while mutation replay, tampering and stale signatures stay rejected', async () => {
  const receipts = new Set<string>();
  const db = {
    collection: () => ({
      insertOne: async ({ _id }: { _id: string }) => {
        if (receipts.has(_id)) throw { code: 11000 };
        receipts.add(_id);
      },
    }),
  };
  const now = new Date('2026-11-30T12:00:00Z'),
    timestamp = String(now.getTime() / 1000),
    signingSecret = 'synthetic-secret';
  const signedRaw = (rawBody: Buffer, contentType = 'application/x-www-form-urlencoded') => {
    const signature =
      'v0=' +
      createHmac('sha256', signingSecret).update(`v0:${timestamp}:`).update(rawBody).digest('hex');
    return { rawBody, signature, timestamp, signingSecret, contentType, db: db as never, now };
  };
  const signed = (payload: unknown) =>
    signedRaw(Buffer.from(new URLSearchParams({ payload: JSON.stringify(payload) }).toString()));
  const read = signed({ type: 'block_suggestion', action_id: 'manual_field', value: '' });
  await verifySignedSlackRequest(read);
  await verifySignedSlackRequest(read);
  assert.equal(receipts.size, 0);
  await assert.rejects(
    verifySignedSlackRequest({ ...read, rawBody: Buffer.from('tampered') }),
    /signature/,
  );
  await assert.rejects(
    verifySignedSlackRequest({ ...read, now: new Date(now.getTime() + 301_000) }),
    /Stale/,
  );
  for (const payload of [
    { type: 'view_submission' },
    { type: 'block_actions', actions: [{ type: 'block_suggestion' }] },
    null,
  ]) {
    const request = signed(payload);
    await verifySignedSlackRequest(request);
    await assert.rejects(verifySignedSlackRequest(request), /Replayed/);
  }
  const payload = JSON.stringify({ type: 'block_suggestion' });
  const ambiguous = new URLSearchParams({ command: '/yeti', payload });
  const limited = new URLSearchParams(Array.from({ length: 1001 }, (_, i) => [`field${i}`, 'x']));
  limited.append('payload', payload);
  const duplicate = new URLSearchParams([
    ['payload', payload],
    ['payload', payload],
  ]);
  for (const request of [
    signedRaw(Buffer.from(ambiguous.toString())),
    signedRaw(Buffer.from(limited.toString())),
    signedRaw(Buffer.from(duplicate.toString())),
    signedRaw(Buffer.from('payload=%7B')),
    signedRaw(Buffer.from(new URLSearchParams({ payload }).toString()), 'application/json'),
    signedRaw(
      Buffer.from(
        JSON.stringify({
          type: 'event_callback',
          text: `hello&payload=${encodeURIComponent(payload)}&tail=x`,
        }),
      ),
      'application/json',
    ),
  ]) {
    await verifySignedSlackRequest(request);
    await assert.rejects(verifySignedSlackRequest(request), /Replayed/);
  }
});
