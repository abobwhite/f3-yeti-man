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

import { createScoringActivationJobs } from '../../../src/modules/entry-ledger/scoring-activation-jobs.ts';
import { seasonScoringProgressView } from '../../../src/modules/entry-ledger/scoring-home.ts';

test('failed durable scoring checkpoints render the recorded error and Retry in the current modal', async () => {
  for (const checkpoint of ['staging', 'staged'] as const) {
    const operationId = crypto.randomUUID();
    const request = {
      _id: crypto.randomUUID(),
      teamId: 'TONE',
      regionId: crypto.randomUUID(),
      actorUserId: 'UADMIN',
      requestId: 'resume-current-modal',
      intent: { kind: 'resume', operationId },
      operationId,
      viewId: 'VSCORING',
      createdAt: new Date(Date.now() - 1000),
    };
    const stored = {
      _id: operationId,
      seasonId: crypto.randomUUID(),
      seasonLabel: 'Winter',
      seasonStartDate: '2026-11-01',
      seasonEndDate: '2026-12-31',
      status: checkpoint as 'staging' | 'staged' | 'error',
      retryCount: 0,
      version: 1,
      seasons: [],
    };
    let rendered = '';
    const failCheckpoint = async () => {
      stored.status = 'error';
      throw new Error('CHECKPOINT_FAILED');
    };
    const jobs = createScoringActivationJobs({
      db: {
        collection: () => ({
          findOne: async () => request,
          updateOne: async () => ({ matchedCount: 1 }),
        }),
      } as never,
      appId: 'AAPP',
      contexts: {
        resolveWorkspaceContext: async () => ({
          teamId: request.teamId,
          regionId: request.regionId,
          actorUserId: request.actorUserId,
        }),
        requireAdmin: async () => {},
      } as never,
      operations: {} as never,
      previews: {} as never,
      recalculations: { get: async () => stored, stageNext: failCheckpoint } as never,
      publication: { publishNext: failCheckpoint } as never,
      async publishOutcome() {},
      async presentOperation(_context, viewId, operation) {
        assert.equal(viewId, 'VSCORING');
        assert.equal(operation?.status, 'error');
        assert.ok(operation);
        rendered = JSON.stringify(seasonScoringProgressView(operation));
      },
    });
    const result = await jobs.worker({
      teamId: request.teamId,
      regionId: request.regionId,
      payloadRef: request._id,
      operationKey: `scoring-activate:${request._id}`,
    } as never);
    assert.equal(result.status, 'failed');
    assert.match(rendered, /Retry changes/);
    assert.match(rendered, /yeti_scoring_retry/);
    assert.match(rendered, /Winter/);
  }
});
