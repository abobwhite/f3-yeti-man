import assert from 'node:assert/strict';
import test from 'node:test';
import { reopenBrowser } from '../../../src/modules/entry-capture/browser-state.ts';
import {
  historicalAoOptions,
  matchesAdminQuery,
} from '../../../src/modules/entry-ledger/admin-entry-rules.ts';

test('reopening retains the cursor, resets only an expired position, and never retries a denied query', async () => {
  const query = {
    season: 'all' as const,
    status: 'archived' as const,
    sort: 'oldest' as const,
    paxUserId: 'UPAX',
  };
  const cursor = crypto.randomUUID();
  const calls: unknown[] = [];
  assert.equal(
    await reopenBrowser({ query, cursor }, async (q, c) => {
      calls.push([q, c]);
      return 'same';
    }),
    'same',
  );
  assert.deepEqual(calls, [[query, cursor]]);
  calls.length = 0;
  assert.equal(
    await reopenBrowser({ query, cursor }, async (q, c) => {
      calls.push([q, c]);
      if (c) throw new Error('BROWSER_EXPIRED');
      return 'reset';
    }),
    'reset',
  );
  assert.deepEqual(calls, [
    [query, cursor],
    [query, undefined],
  ]);
  for (const message of ['NOT_FOUND_OR_FORBIDDEN', 'BROWSER_FILTER_INVALID', 'OTHER']) {
    let count = 0;
    await assert.rejects(() =>
      reopenBrowser({ query, cursor }, async () => {
        count++;
        throw new Error(message);
      }),
    );
    assert.equal(count, 1);
  }
  await assert.rejects(() =>
    reopenBrowser({ query }, async () => {
      throw new Error('BROWSER_EXPIRED');
    }),
  );
  await reopenBrowser(undefined, async (q, c) => {
    assert.deepEqual(q, { season: 'current', status: 'active', sort: 'newest' });
    assert.equal(c, undefined);
  });
});
test('historical AO choices use retained names, configured renamed labels win, and result notices match every filter', () => {
  const aoId = crypto.randomUUID(),
    other = crypto.randomUUID(),
    unknown = crypto.randomUUID();
  assert.deepEqual(
    historicalAoOptions(
      [{ aoId, name: 'Renamed' }],
      [{ aoId, name: 'Old' }, { aoId: other, name: 'Downrange AO' }, { aoId: unknown }],
    ),
    [
      { value: aoId, label: 'Renamed' },
      { value: other, label: 'Downrange AO' },
      { value: unknown, label: 'Historical AO' },
    ],
  );
  assert.deepEqual(
    historicalAoOptions(
      [],
      [
        { aoId: other },
        { aoId: other, name: 'Retained name' },
        { aoId: other, name: 'Older name' },
      ],
    ),
    [{ value: other, label: 'Retained name' }],
  );
  const season = crypto.randomUUID();
  const entry = { seasonId: season, status: 'active' as const, aoId, paxUserIds: ['UPAX'] };
  const query = {
    season,
    status: 'active' as const,
    sort: 'newest' as const,
    aoId,
    paxUserId: 'UPAX',
  };
  assert.equal(matchesAdminQuery(query, entry), true);
  for (const changed of [
    { season: crypto.randomUUID() },
    { status: 'archived' as const },
    { aoId: other },
    { paxUserId: 'UOTHER' },
  ])
    assert.equal(matchesAdminQuery({ ...query, ...changed }, entry), false);
  assert.equal(matchesAdminQuery({ ...query, season: 'all', status: 'all' }, entry), true);
  assert.equal(matchesAdminQuery({ ...query, season: 'current' }, entry), true);
});
