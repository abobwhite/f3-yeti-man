import assert from 'node:assert/strict';
import test from 'node:test';
import { canFillMissingNationTemperature } from '../../../src/modules/entry-capture/nation-edit-rules.ts';
import {
  backfillOutcomeText,
  backfillTemperature,
} from '../../../src/modules/f3-ingestion/season-backfill.ts';

test('bulk temperature input accepts the single-workout rules and rejects invalid readings', () => {
  assert.equal(backfillTemperature(' -10.5 '), -10.5);
  assert.equal(backfillTemperature('0'), 0);
  assert.equal(backfillTemperature('-40'), -40);
  assert.equal(backfillTemperature('120'), 120);
  for (const value of ['', '120.1', '-40.1', '0°C', '1e2', 'NaN'])
    assert.throws(() => backfillTemperature(value));
});

test('missing and unavailable readings offer bulk entry, while malformed data goes to review', () => {
  assert.equal(canFillMissingNationTemperature({ status: 'review', reason: 'MISSING' }), true);
  assert.equal(canFillMissingNationTemperature({ status: 'review', reason: 'UNAVAILABLE' }), true);
  assert.equal(canFillMissingNationTemperature({ status: 'review', reason: 'INVALID' }), false);
  assert.equal(
    canFillMissingNationTemperature({ status: 'review', reason: 'OUT_OF_RANGE' }),
    false,
  );
});

test('private notices distinguish paused, needs-input, and completed imports', () => {
  const counts = { queued: 0, saved: 2, skipped: 1, weather: 0, review: 0 };
  assert.match(backfillOutcomeText('failed', 'Winter', counts), /error.*retry/);
  assert.match(
    backfillOutcomeText('waiting', 'Winter', { ...counts, weather: 2, review: 3 }),
    /needs your input.*enter temperatures.*review/,
  );
  assert.match(backfillOutcomeText('waiting', 'Winter', counts), /is complete.*2 imported/);
});
