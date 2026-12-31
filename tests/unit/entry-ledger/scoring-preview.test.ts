import assert from 'node:assert/strict';
import test from 'node:test';
import { scoringImpact } from '../../../src/modules/entry-ledger/scoring-preview-rules.ts';

const bands = [{ minF: -40, maxF: 120, points: 20 }];
const facts = [
  {
    entryId: 'a',
    temperatureF: 0,
    pointsPerPax: 40,
    paxUserIds: ['UA', 'UA'],
    status: 'active' as const,
    workoutReference: { localDate: '2026-11-01', aoId: 'ao' },
  },
  {
    entryId: 'b',
    temperatureF: 30,
    pointsPerPax: 0,
    paxUserIds: ['UB'],
    status: 'active' as const,
    workoutReference: { localDate: '2026-11-01', aoId: 'ao' },
  },
  {
    entryId: 'c',
    temperatureF: 30,
    pointsPerPax: 10,
    paxUserIds: ['UA'],
    status: 'archived' as const,
    workoutReference: { localDate: '2026-11-02', aoId: 'ao' },
  },
];
test('impact includes retained archive scores but excludes them from ranks, days, patch and AO totals', () => {
  const impact = scoringImpact(facts, bands);
  assert.equal(impact.retainedEntries, 3);
  assert.equal(impact.activeEntries, 2);
  assert.deepEqual(
    impact.entries.map((x) => [x.oldPoints, x.newPoints]),
    [
      [40, 20],
      [0, 20],
      [10, 20],
    ],
  );
  assert.deepEqual(
    impact.pax.map((x) => [
      x.userId,
      x.before.points,
      x.after.points,
      x.before.rank,
      x.after.rank,
      x.before.days,
      x.after.days,
      x.before.patch,
      x.after.patch,
    ]),
    [
      ['UA', 40, 20, 1, 1, 1, 1, true, false],
      ['UB', 0, 20, 2, 1, 0, 1, false, false],
    ],
  );
  assert.deepEqual(impact.aos, [
    { aoId: 'ao', oldPoints: 40, newPoints: 40, oldRank: 1, newRank: 1 },
  ]);
});
test('positive-to-zero transitions remove qualifying days and retain zero participants', () => {
  const result = scoringImpact(facts, [{ minF: -40, maxF: 120, points: 0 }]);
  assert.equal(result.pax[0]?.after.days, 0);
  assert.equal(result.pax[1]?.after.rank, 1);
});
test('impact rejects unsafe individual and regional aggregate arithmetic', () => {
  assert.throws(
    () => scoringImpact(facts, [{ minF: -40, maxF: 120, points: Number.MAX_SAFE_INTEGER }]),
    /safe integer/,
  );
});

test('AO rankings and shared PAX ranks change with split policies while same-day attendances count once', () => {
  assert.ok(facts[0]);
  assert.ok(facts[1]);
  const rows = [
    {
      ...facts[0],
      entryId: 'a',
      paxUserIds: ['UA'],
      pointsPerPax: 3,
      temperatureF: -10,
      workoutReference: { localDate: '2026-11-01', aoId: 'one' },
    },
    {
      ...facts[0],
      entryId: 'b',
      paxUserIds: ['UA'],
      pointsPerPax: 3,
      temperatureF: -10,
      workoutReference: { localDate: '2026-11-01', aoId: 'one' },
    },
    {
      ...facts[1],
      entryId: 'c',
      paxUserIds: ['UB', 'UC'],
      pointsPerPax: 1,
      temperatureF: 30,
      workoutReference: { localDate: '2026-11-01', aoId: 'two' },
    },
  ];
  const result = scoringImpact(rows, [
    { minF: -40, maxF: 0, points: 0 },
    { minF: 1, maxF: 120, points: 5 },
  ]);
  assert.deepEqual(result.aos, [
    { aoId: 'one', oldPoints: 6, newPoints: 0, oldRank: 1, newRank: 2 },
    { aoId: 'two', oldPoints: 2, newPoints: 10, oldRank: 2, newRank: 1 },
  ]);
  assert.deepEqual(
    result.pax.map((p) => [p.userId, p.before.days, p.after.days, p.before.rank, p.after.rank]),
    [
      ['UA', 1, 0, 1, 3],
      ['UB', 1, 1, 2, 1],
      ['UC', 1, 1, 2, 1],
    ],
  );
});

test('scoring preview uses each threshold without changing earned points', () => {
  const impact = scoringImpact(facts, bands, 1, 100);
  assert.ok(impact.pax.some((row) => row.before.patch));
  assert.ok(impact.pax.every((row) => !row.after.patch));
});
