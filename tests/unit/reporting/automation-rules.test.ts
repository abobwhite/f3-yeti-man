import assert from 'node:assert/strict';
import test from 'node:test';
import {
  automationInputSchema,
  dueOccurrence,
  nextOccurrence,
  resolveLocalOccurrence,
} from '../../../src/modules/reporting/automation-rules.ts';

const season = { startDate: '2026-01-01', endDate: '2026-12-31' };
const schedule = {
  frequency: 'daily' as const,
  localTime: '08:00',
  timezone: 'America/Chicago',
};
test('daily and weekly occurrences use local dates, inclusive season bounds and no expired catch-up', () => {
  assert.equal(nextOccurrence(schedule, season, new Date('2026-01-01T00:00Z'))?.date, '2026-01-01');
  const due = dueOccurrence(
    schedule,
    season,
    new Date('2026-12-31T23:00Z'),
    new Date('2026-01-01Z'),
  );
  assert.equal(due?.at.toISOString(), '2026-12-31T14:00:00.000Z');
  assert.equal(
    dueOccurrence(schedule, season, new Date('2027-01-01T06:00Z'), new Date('2026-01-01Z')),
    undefined,
  );
  assert.equal(nextOccurrence(schedule, season, new Date('2026-12-31T14:00Z')), undefined);
  assert.equal(
    dueOccurrence(
      { ...schedule, frequency: 'weekly', weekday: 1 },
      season,
      new Date('2026-12-31T23:00Z'),
      new Date('2026-01-01Z'),
    )?.date,
    '2026-12-28',
  );
  assert.equal(
    dueOccurrence(schedule, season, new Date('2026-11-20T20:00Z'), new Date('2026-11-20T15:00Z')),
    undefined,
  );
});
test('DST gaps run at the first valid instant and folds run only at the first occurrence', () => {
  assert.equal(
    resolveLocalOccurrence('2026-03-08', '02:30', 'America/Chicago').toISOString(),
    '2026-03-08T08:00:00.000Z',
  );
  assert.equal(
    resolveLocalOccurrence('2026-11-01', '01:30', 'America/Chicago').toISOString(),
    '2026-11-01T06:30:00.000Z',
  );
  assert.equal(
    resolveLocalOccurrence('2026-09-09', '07:07', 'Australia/Adelaide').toISOString(),
    '2026-09-08T21:37:00.000Z',
  );
  const fold = { ...schedule, localTime: '01:30' };
  assert.equal(nextOccurrence(fold, season, new Date('2026-11-01T06:31Z'))?.date, '2026-11-02');
  assert.equal(
    resolveLocalOccurrence('2026-09-09', '07:07', 'Asia/Kathmandu').toISOString(),
    '2026-09-09T01:22:00.000Z',
  );
});
test('automation catalog rejects personal reports, unsupported details, invalid schedules and scope', () => {
  const value = {
    name: 'Weekly',
    seasonId: crypto.randomUUID(),
    channelId: 'CLOCAL',
    state: 'paused',
    ...schedule,
    sections: [{ type: 'leaderboard', details: [], rowLimit: 20 }],
  };
  assert.ok(automationInputSchema.safeParse(value).success);
  for (const type of ['me', 'unknown'])
    assert.equal(
      automationInputSchema.safeParse({ ...value, sections: [{ type, details: [], rowLimit: 20 }] })
        .success,
      false,
    );
  for (const override of [
    { localTime: '25:00' },
    { frequency: 'weekly' },
    { timezone: 'Invalid/Zone' },
    { channelId: 'DOTHER' },
    { sections: [{ type: 'ao', details: [], rowLimit: 20 }] },
    { sections: [{ type: 'cold', details: ['patch'], rowLimit: 20 }] },
  ])
    assert.equal(automationInputSchema.safeParse({ ...value, ...override }).success, false);
});
