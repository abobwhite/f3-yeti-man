import assert from 'node:assert/strict';
import test from 'node:test';
import type { Entry } from '../../../src/modules/entry-ledger/entry-repository.ts';
import { createReportMetrics } from '../../../src/modules/entry-ledger/report-reads.ts';
import { safeReportLabel } from '../../../src/modules/reporting/labels.ts';
import {
  regionLocalDate,
  SeasonSelectionRequired,
  selectReportSeason,
} from '../../../src/modules/reporting/season-selector.ts';
import { rankReportRows } from '../../../src/modules/reporting/snapshots.ts';

const seasons = [
  {
    seasonId: 'spring',
    selector: 'custom-spring',
    label: 'Spring',
    startDate: '2026-01-01',
    endDate: '2026-04-01',
  },
  {
    seasonId: 'winter',
    selector: 'testing',
    label: 'Winter',
    startDate: '2026-11-01',
    endDate: '2026-12-31',
  },
];
test('season defaults use inclusive local dates and latest started; custom selectors and upcoming-only are explicit', () => {
  assert.equal(regionLocalDate(new Date('2026-11-01T00:30:00Z'), 'America/Chicago'), '2026-10-31');
  assert.equal(selectReportSeason(seasons, '2026-11-01').seasonId, 'winter');
  assert.equal(selectReportSeason(seasons, '2026-12-31').seasonId, 'winter');
  assert.equal(selectReportSeason(seasons, '2026-10-31').seasonId, 'spring');
  assert.equal(selectReportSeason(seasons, '2027-01-01').seasonId, 'winter');
  assert.equal(selectReportSeason(seasons, '2026-11-23', 'custom-spring').seasonId, 'spring');
  assert.throws(
    () => selectReportSeason(seasons, '2026-11-23', 'unknown'),
    /REPORT_SEASON_UNKNOWN/,
  );
  assert.throws(
    () => selectReportSeason(seasons, '2025-01-01'),
    (error) => error instanceof SeasonSelectionRequired && error.upcoming.length === 2,
  );
  assert.throws(() => selectReportSeason([], '2026-11-23'), /REPORT_SEASON_SELECTION_REQUIRED/);
  const sameStart = [
    { ...seasons[0], seasonId: 'z' },
    { ...seasons[0], seasonId: 'a' },
  ];
  assert.equal(selectReportSeason(sameStart, '2026-10-01').seasonId, 'a');
});
test('metrics credit each attendee once, distinguish positive dates from zero attendance and preserve stable identities', () => {
  const metrics = createReportMetrics();
  const add = (points: number, date: string, ids: string[]) =>
    metrics.add({
      pointsPerPax: points,
      paxUserIds: ids,
      workoutReference: { localDate: date },
    } as Entry);
  add(2, '2026-11-23', ['UONE', 'UONE', 'UTWO']);
  add(3, '2026-11-23', ['UONE']);
  add(0, '2026-11-24', ['UONE', 'UZERO']);
  add(1, '2026-11-25', ['UONE']);
  assert.deepEqual(metrics.rows(), [
    { userId: 'UONE', points: 6, qualifyingDays: 2, attendanceCount: 4 },
    { userId: 'UTWO', points: 2, qualifyingDays: 1, attendanceCount: 1 },
    { userId: 'UZERO', points: 0, qualifyingDays: 0, attendanceCount: 1 },
  ]);
  const bounded = createReportMetrics();
  assert.throws(
    () =>
      bounded.add({
        pointsPerPax: 0,
        paxUserIds: Array.from({ length: 10_001 }, (_, i) => `U${i}`),
        workoutReference: { localDate: '2026-11-23' },
      } as Entry),
    /REPORT_TOO_LARGE/,
  );
  const invalid = createReportMetrics();
  invalid.add({
    pointsPerPax: Number.MAX_SAFE_INTEGER + 1,
    paxUserIds: ['UONE'],
    workoutReference: { localDate: '2026-11-23' },
  } as Entry);
  assert.throws(() => invalid.rows());
});
test('competition ranks survive page boundaries, label and ID are presentation order only', () => {
  const base = { attendanceCount: 1, inactive: false, points: 40, qualifyingDays: 2 };
  const rows = rankReportRows([
    { ...base, userId: 'UZ', label: 'Same' },
    { ...base, userId: 'UA', label: 'Same' },
    { ...base, userId: 'UB', label: 'Before', points: 39 },
    { ...base, userId: 'UC', label: 'A', qualifyingDays: 3 },
  ]);
  assert.deepEqual(
    rows.map(({ userId, rank }) => [userId, rank]),
    [
      ['UC', 1],
      ['UA', 2],
      ['UZ', 2],
      ['UB', 4],
    ],
  );
  assert.deepEqual(
    rows.slice(2).map((row) => row.rank),
    [2, 4],
  );
  assert.deepEqual(rankReportRows([]), []);
  assert.equal(safeReportLabel('\u0000<@all>&Alex\n'), 'allAlex');
  assert.equal(safeReportLabel('x'.repeat(100)).length, 80);
});
