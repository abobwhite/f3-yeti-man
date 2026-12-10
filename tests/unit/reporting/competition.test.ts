import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildCompetitionReport,
  parseReportCommand,
  reportDefinitions,
} from '../../../src/modules/reporting/competition.ts';

const facts = [
  {
    entryId: 'a',
    aoId: 'ao',
    localDate: '2026-11-23',
    localStartTime: '05:30',
    timezone: 'UTC',
    startAtUtc: new Date('2026-11-23T05:30Z'),
    temperatureF: 32,
    points: 2,
    userIds: ['UA', 'UA', 'UB'],
  },
  {
    entryId: 'b',
    aoId: 'other',
    localDate: '2026-11-23',
    localStartTime: '06:30',
    timezone: 'UTC',
    startAtUtc: new Date('2026-11-23T06:30Z'),
    temperatureF: 32.4,
    points: 40,
    userIds: ['UB'],
  },
  {
    entryId: 'c',
    aoId: 'ao',
    localDate: '2026-11-23',
    localStartTime: '07:30',
    timezone: 'UTC',
    startAtUtc: new Date('2026-11-23T07:30Z'),
    temperatureF: 0,
    points: 0,
    userIds: ['UA', 'UZ'],
  },
];
const labels = new Map([
  ['UA', 'Same'],
  ['UB', 'Same'],
]);
test('all report metrics use entry attendance, actual cold readings, regional patch and AO sort', () => {
  const points = buildCompetitionReport('leaderboard', facts, labels, 'UA');
  assert.deepEqual(
    points.rows.map((r) => [r.id, r.points, r.days, r.cold, r.rank]),
    [
      ['UB', 42, 1, 1, 1],
      ['UA', 2, 1, 2, 2],
      ['UZ', 0, 0, 1, 3],
    ],
  );
  const cold = buildCompetitionReport('cold', facts, labels, 'UA');
  assert.deepEqual(
    cold.rows.map((r) => [r.id, r.rank]),
    [
      ['UA', 1],
      ['UB', 2],
      ['UZ', 2],
    ],
  );
  const ao = buildCompetitionReport('ao', facts, labels, 'UA', 'ao');
  assert.equal(ao.aoTotal, 4);
  assert.deepEqual(
    ao.rows.map((r) => [r.id, r.points, r.regionalPoints, r.rank]),
    [
      ['UA', 2, 2, 1],
      ['UB', 2, 42, 1],
      ['UZ', 0, 0, 3],
    ],
  );
  const aos = buildCompetitionReport('aos', facts, labels, 'UA');
  assert.deepEqual(
    aos.rows.map((r) => [r.id, r.points, r.attendanceCount]),
    [
      ['other', 40, 1],
      ['ao', 4, 4],
    ],
  );
  const me = buildCompetitionReport('me', facts, labels, 'UA');
  assert.equal(me.personal?.rank, 2);
  assert.equal(me.personal?.remaining, 38);
  assert.deepEqual(
    me.rows.map((r) => r.id),
    ['c', 'a'],
  );
  assert.equal(buildCompetitionReport('me', facts, labels, 'UNONE').personal?.points, 0);
});
test('command grammar accepts explicit season and local AO, rejects unknown/spoofed selectors', () => {
  assert.deepEqual(parseReportCommand('cold ao:Test-AO season:test'), {
    type: 'cold',
    aoSelector: 'Test-AO',
    selector: 'test',
  });
  assert.deepEqual(parseReportCommand('ao Test AO season:test'), {
    type: 'ao',
    aoSelector: 'Test AO',
    selector: 'test',
  });
  for (const text of [
    'me UOTHER',
    'leaderboard extra',
    'cold season:test season:other',
    'ao',
    'cold ao:x ao:y',
    'me ao:x',
    'aos ao:x',
  ])
    assert.throws(() => parseReportCommand(text));
  assert.equal(parseReportCommand('log'), undefined);
});
test('rank ties use only the selected metric and patch boundaries remain regional', () => {
  const input = [39, 40, 41, 0].map((points, i) => ({
    ...facts[0],
    entryId: String(i),
    points,
    userIds: [`U${i}`],
  }));
  const result = buildCompetitionReport('leaderboard', input, new Map(), 'U0');
  assert.deepEqual(
    result.rows.map((r) => r.points),
    [41, 40, 39, 0],
  );
  assert.equal(buildCompetitionReport('me', input, new Map(), 'U1').personal?.remaining, 0);
  const equal = buildCompetitionReport(
    'leaderboard',
    [...input, { ...facts[0], entryId: 'extra', points: 1, userIds: ['U0'] }],
    new Map(),
    'U0',
  );
  assert.deepEqual(
    equal.rows.map((r) => r.rank),
    [1, 2, 2, 4],
  );
  const empty = buildCompetitionReport('aos', [], new Map(), 'U0');
  assert.deepEqual(empty.rows, []);
  assert.throws(
    () =>
      buildCompetitionReport(
        'leaderboard',
        [
          { ...facts[0], points: Number.MAX_SAFE_INTEGER },
          { ...facts[0], points: 1 },
        ],
        new Map(),
        'UA',
      ),
    /REPORT_TOO_LARGE/,
  );
  assert.throws(
    () =>
      buildCompetitionReport(
        'aos',
        [{ ...facts[0], points: Number.MAX_SAFE_INTEGER }],
        new Map(),
        'UA',
      ),
    /REPORT_TOO_LARGE/,
  );
});

test('the reusable report registry includes all nonpersonal metrics and excludes personal scheduling', () => {
  assert.equal(reportDefinitions.cold.id, 'cold-entry-leaderboard');
  assert.equal(reportDefinitions.ao.id, 'ao-results');
  assert.deepEqual(Object.values(reportDefinitions).filter((r) => r.schedulable).length, 4);
  assert.equal(reportDefinitions.me.schedulable, false);
});
test('visible PAX leaderboards include positive-point participants and recompute cold ranks after filtering', async () => {
  const { visibleReportRows } = await import('../../../src/modules/reporting/competition.ts');
  const rows = buildCompetitionReport('cold', facts, labels, 'UA').rows;
  const visible = visibleReportRows('cold', [
    { ...rows[0], id: 'UZERO', points: 0, cold: 99 },
    ...rows,
  ]);
  assert.deepEqual(
    visible.map((r) => [r.id, r.rank]),
    [
      ['UA', 1],
      ['UB', 2],
    ],
  );
  const all = buildCompetitionReport(
    'aos',
    facts,
    labels,
    'UA',
    undefined,
    new Map([['empty', 'Empty AO']]),
  );
  assert.equal(all.rows.find((r) => r.id === 'empty')?.points, 0);
});
