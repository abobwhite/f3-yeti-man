import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import {
  nextCheckpoint,
  retryRecalculation,
  stageEntryScore,
} from '../../../src/modules/entry-ledger/recalculation-batches.ts';

const id = randomUUID(),
  entry = {
    _id: id,
    schemaVersion: 1 as const,
    entryId: id,
    teamId: 'TONE',
    regionId: randomUUID(),
    seasonId: randomUUID(),
    workoutReference: {
      aoId: randomUUID(),
      localDate: '2026-11-01',
      localStartTime: '05:30',
      timezone: 'UTC',
      offset: '+00:00',
      startAtUtc: new Date('2026-11-01T05:30Z'),
    },
    temperatureF: 0,
    paxUserIds: ['UPAX'],
    sourceQUserIds: [],
    pointsPerPax: 5,
    scoringPolicyId: randomUUID(),
    scoringPolicyRevision: 1,
    generationId: 'old',
    status: 'archived' as const,
    version: 1,
    createdBy: 'UADMIN',
    updatedBy: 'UADMIN',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
test('staging preserves archived facts and published entry while producing immutable score/audit intent', () => {
  const before = structuredClone(entry),
    policy = { _id: randomUUID(), revision: 2, bands: [{ minF: -40, maxF: 120, points: 3 }] };
  const staged = stageEntryScore(
    entry,
    policy,
    {
      operationId: randomUUID(),
      generationId: randomUUID(),
      actorUserId: 'UADMIN',
      reason: 'Reviewed policy',
    },
    new Date(),
  );
  assert.deepEqual(entry, before);
  assert.equal(staged.score.pointsPerPax, 3);
  assert.equal(staged.score.factVersion, 1);
  assert.equal(staged.revision.after.version, entry.version);
  assert.equal(staged.revision.after.version, staged.score.factVersion);
  assert.equal(staged.revision.after.status, 'archived');
  assert.deepEqual(staged.revision.after.workoutReference, entry.workoutReference);
  assert.equal(staged.revision.before.pointsPerPax, 5);
});
test('checkpoints reject missing, extra or out-of-order entries and complete exact boundaries', () => {
  assert.deepEqual(nextCheckpoint({ expectedCount: 2, stagedCount: 0 }, ['a', 'b'], true), {
    expectedCount: 2,
    stagedCount: 2,
    cursor: 'b',
    status: 'staged',
  });
  assert.throws(
    () => nextCheckpoint({ expectedCount: 2, stagedCount: 0 }, ['a'], true),
    /FACTS_CHANGED/,
  );
  assert.throws(
    () => nextCheckpoint({ expectedCount: 1, stagedCount: 0 }, ['a', 'b'], false),
    /FACTS_CHANGED/,
  );
  assert.throws(
    () => nextCheckpoint({ expectedCount: 3, stagedCount: 1, cursor: 'b' }, ['a'], false),
    /CURSOR/,
  );
  assert.equal(nextCheckpoint({ expectedCount: 0, stagedCount: 0 }, [], true).status, 'staged');
});
test('same-operation retry is bounded and staged work stays awaiting publication', () => {
  assert.equal(retryRecalculation('error', 4), 5);
  assert.throws(() => retryRecalculation('error', 5), /RETRY_EXHAUSTED/);
  assert.throws(() => retryRecalculation('staged', 0), /NOT_FAILED/);
});

test('write-fence failures explain that scoring is in progress without suggesting edits to facts', async () => {
  const { editorErrorMessage } = await import(
    '../../../src/modules/entry-capture/editor-fields.ts'
  );
  const { wizardError } = await import(
    '../../../src/modules/workspace-foundation/configuration-wizard/errors.ts'
  );
  const { seasonTransitionNotice } = await import(
    '../../../src/modules/entry-ledger/season-home.ts'
  );
  assert.match(editorErrorMessage('SCORING_UPDATE_IN_PROGRESS'), /scoring update is in progress/i);
  assert.match(wizardError(new Error('SCORING_UPDATE_IN_PROGRESS')) ?? '', /until publication/);
  assert.match(
    seasonTransitionNotice(new Error('SCORING_UPDATE_IN_PROGRESS')),
    /until publication/,
  );
});
