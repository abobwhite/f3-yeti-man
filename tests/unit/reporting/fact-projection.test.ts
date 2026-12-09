import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Entry } from '../../../src/modules/entry-ledger/entry-repository.ts';
import { reportFact } from '../../../src/modules/entry-ledger/report-facts.ts';

test('report facts preserve exact accepted temperature, unique credited attendance and original workout context', () => {
  const entry = {
    entryId: randomUUID(),
    workoutReference: {
      aoId: 'ao',
      localDate: '2026-11-23',
      localStartTime: '05:30',
      timezone: 'America/Chicago',
      startAtUtc: new Date('2026-11-23T11:30Z'),
    },
    temperatureF: 32,
    temperatureSnapshot: { temperatureF: 32.4 },
    pointsPerPax: 2,
    paxUserIds: ['UA', 'UA', 'UB'],
  } as Entry;
  const projected = reportFact(entry);
  assert.equal(projected.temperatureF, 32.4);
  assert.equal(projected.points, 2);
  assert.deepEqual(projected.userIds, ['UA', 'UB']);
  assert.equal(projected.timezone, 'America/Chicago');
  assert.equal(projected.localDate, '2026-11-23');
  assert.equal(projected.startAtUtc.toISOString(), '2026-11-23T11:30:00.000Z');
  assert.equal(
    reportFact({ ...entry, temperatureSnapshot: undefined, temperatureF: -1 }).temperatureF,
    -1,
  );
  assert.throws(() => reportFact({ ...entry, pointsPerPax: NaN }));
});
