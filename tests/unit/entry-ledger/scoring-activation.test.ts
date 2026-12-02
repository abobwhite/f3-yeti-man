import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nextScoringCheckpoint,
  retryableScoringFailure,
} from '../../../src/modules/entry-ledger/scoring-activation-jobs.ts';

test('activation chooses publication only after every staging checkpoint and stops failed operations for explicit review', () => {
  assert.equal(nextScoringCheckpoint('staging'), 'stage');
  assert.equal(nextScoringCheckpoint('staged'), 'publish');
  assert.equal(nextScoringCheckpoint('publishing'), 'publish');
  assert.equal(nextScoringCheckpoint('completed'), 'complete');
  assert.equal(nextScoringCheckpoint('error'), 'review');
});

test('activation retries transient local transaction failures while stale proposals, authorization and unknown errors require review', () => {
  for (const message of [
    'ADMIN_TRANSACTION_RETRY_EXHAUSTED',
    'WriteConflict',
    'temporarily unavailable',
  ])
    assert.equal(retryableScoringFailure(new Error(message)), true);
  for (const error of [
    new Error('SCORING_PREVIEW_STALE'),
    new Error('NOT_FOUND_OR_FORBIDDEN'),
    new Error('Unknown failure'),
    null,
    'WriteConflict',
  ])
    assert.equal(retryableScoringFailure(error), false);
});
