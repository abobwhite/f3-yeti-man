import assert from 'node:assert/strict';
import test from 'node:test';
import {
  manualTemperatureSnapshot,
  roundingRule,
  scoringTemperature,
  temperatureSnapshotSchema,
} from '../../../src/shared/temperature-snapshot.ts';

test('weather scoring preserves raw readings and rounds halves away from zero within the supported domain', () => {
  for (const [raw, expected] of [
    [-40, -40],
    [-20.6, -21],
    [-20.5, -21],
    [-20.49, -20],
    [-0.5, -1],
    [-0.49, 0],
    [-0, 0],
    [0, 0],
    [0.49, 0],
    [0.49999999999999994, 0],
    [-0.49999999999999994, 0],
    [0.5, 1],
    [20.49, 20],
    [20.5, 21],
    [20.6, 21],
    [119.5, 120],
    [120, 120],
  ]) {
    assert.equal(scoringTemperature(raw), expected);
    assert.equal(Object.is(scoringTemperature(raw), -0), false);
  }
  for (const invalid of [-40.01, 120.01, Number.NaN, Infinity, -Infinity, '20.6', null])
    assert.throws(() => scoringTemperature(invalid));
});

test('manual snapshots label local provenance and retain strict existing manual validation', () => {
  assert.deepEqual(manualTemperatureSnapshot(20), {
    origin: 'manual',
    temperatureF: 20,
    scoringTemperatureF: 20,
    roundingRule,
  });
  for (const value of [20.6, -41, 121, '20', Number.NaN])
    assert.throws(() => manualTemperatureSnapshot(value));
});

test('F3 Nation App snapshots retain exact reading, source identity and fetch provenance with a consistent scoring value', () => {
  const input = {
    origin: 'f3-nation',
    temperatureF: 20.6,
    scoringTemperatureF: 21,
    roundingRule,
    eventInstanceId: 30,
    regionId: 10,
    aoId: 20,
    weatherSource: 'nws',
    observedAt: '2026-12-01T10:30:00Z',
    fetchedAt: new Date('2026-12-01T11:00:00Z'),
  };
  assert.deepEqual(temperatureSnapshotSchema.parse(input), input);
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, scoringTemperatureF: 20 }));
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, roundingRule: 'unknown' }));
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, eventInstanceId: undefined }));
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, regionId: 0 }));
  assert.throws(() =>
    temperatureSnapshotSchema.parse({ ...input, fetchedAt: new Date('invalid') }),
  );
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, temperatureF: 120.1 }));
  assert.throws(() => temperatureSnapshotSchema.parse({ ...input, origin: 'manual' }));
  const corrected = { ...input, weatherSource: undefined, observedAt: undefined };
  assert.equal(temperatureSnapshotSchema.parse(corrected).temperatureF, 20.6);
});
