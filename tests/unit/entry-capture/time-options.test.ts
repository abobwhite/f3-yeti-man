import assert from 'node:assert/strict';
import test from 'node:test';
import { quarterHours, timeSuggestions } from '../../../src/shared/clock-times.ts';

test('time suggestions cover all quarter hours and preserve valid precise typed or saved times', () => {
  assert.equal(quarterHours.length, 96);
  const all = timeSuggestions('');
  assert.equal(new Set(all.map((o) => o.value)).size, 96);
  assert.deepEqual(
    all.slice(0, 3).map((o) => o.value),
    ['00:00', '00:15', '00:30'],
  );
  assert.equal(all.at(-1)?.value, '23:45');
  for (const [typed, expected] of [
    ['05:31', '05:31'],
    ['5:31 PM', '17:31'],
    ['12:00 AM', '00:00'],
    ['12:00 PM', '12:00'],
  ]) {
    assert.ok(timeSuggestions(typed).some((o) => o.value === expected));
  }
  const saved = timeSuggestions('', '05:31');
  assert.equal(saved.length, 97);
  assert.equal(saved[0].value, '05:31');
  assert.equal(timeSuggestions('', '05:30').length, 96);
  for (const invalid of ['24:00', '12:60', '0:30 AM', '-1:30', 'garbage'])
    assert.equal(timeSuggestions(invalid).length, 0);
  assert.ok(
    timeSuggestions('5:').every((o) => o.text.text.includes('5:') || o.value.includes('5:')),
  );
});
