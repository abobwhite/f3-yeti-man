import assert from 'node:assert/strict';
import test from 'node:test';
import { timeOption } from '../../../src/shared/clock-times.ts';
import {
  displayPoints,
  displayRegionalTimestamp,
  displayTime,
  displayWorkoutDate,
} from '../../../src/shared/date-format.ts';

test('display formatting uses padded calendar dates, minute precision and region-local 24-hour time', () => {
  assert.equal(displayWorkoutDate('2026-09-09'), '09-09-2026');
  assert.equal(displayWorkoutDate('Choose start'), 'Choose start');
  assert.equal(
    displayRegionalTimestamp(new Date('2026-09-09T12:07:42Z'), 'America/Chicago'),
    '09-09-2026 @ 07:07 America/Chicago',
  );
  assert.equal(displayTime('7:07:42', 'UTC'), '07:07 UTC');
  assert.equal(timeOption('7:07 PM')?.text.text, '19:07');
  assert.equal(timeOption('7:07 PM', 'America/Chicago')?.text.text, '19:07 America/Chicago');
  assert.equal(displayTime('2026-09-09T07:07:42Z'), '09-09-2026 @ 07:07 UTC');
});
test('point counts inflect independently of qualifiers and preserve zero/negative temperature semantics', () => {
  assert.equal(displayPoints(1), '1 point');
  assert.equal(displayPoints(0), '0 points');
  assert.equal(displayPoints(2), '2 points');
  assert.equal(displayPoints(1, 'AO'), '1 AO point');
  assert.equal(displayPoints('1', 'total'), '1 total point');
});
