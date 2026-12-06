import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertPublicationReady,
  resolvePublishedScore,
} from '../../../src/modules/entry-ledger/published-scores.ts';

const pointer = { generationId: 'new', scoringPolicyId: 'policy', scoringPolicyRevision: 2 };
const entry = {
  entryId: 'entry',
  seasonId: 'season',
  teamId: 'TONE',
  regionId: 'region',
  version: 7,
  pointsPerPax: 2,
  scoringPolicyId: 'old',
  scoringPolicyRevision: 1,
  generationId: 'old',
};
test('published resolution requires current fact version and the exact published policy/generation', () => {
  const projection = { ...entry, factVersion: 7, ...pointer, pointsPerPax: 4 };
  assert.equal(resolvePublishedScore(entry as never, pointer, projection as never).pointsPerPax, 4);
  assert.equal(resolvePublishedScore(entry as never, undefined, undefined).pointsPerPax, 2);
  for (const invalid of [
    undefined,
    { ...projection, factVersion: 6 },
    { ...projection, generationId: 'old' },
    { ...projection, scoringPolicyRevision: 1 },
    { ...projection, seasonId: 'foreign' },
    { ...projection, teamId: 'TTWO' },
    { ...projection, regionId: 'foreign' },
    { ...projection, entryId: 'foreign' },
    { ...projection, scoringPolicyId: 'wrong' },
    { ...projection, pointsPerPax: -1 },
    { ...projection, pointsPerPax: Number.MAX_SAFE_INTEGER + 1 },
  ])
    assert.throws(
      () => resolvePublishedScore(entry as never, pointer, invalid as never),
      /PUBLISHED_SCORE_UNAVAILABLE/,
    );
});
test('publication accepts only exact, fully staged generations', () => {
  assert.doesNotThrow(() =>
    assertPublicationReady({ expectedCount: 2, stagedCount: 2, status: 'staged' }, 2, 2, 2),
  );
  for (const counts of [
    [1, 2, 2],
    [2, 1, 2],
    [2, 2, 1],
    [3, 2, 2],
  ])
    assert.throws(
      () =>
        assertPublicationReady(
          { expectedCount: 2, stagedCount: 2, status: 'staged' },
          ...(counts as [number, number, number]),
        ),
      /INCOMPLETE_GENERATION/,
    );
  assert.throws(
    () => assertPublicationReady({ expectedCount: 2, stagedCount: 1, status: 'pending' }, 2, 2, 2),
    /INCOMPLETE_GENERATION/,
  );
});

test('publication validates immutable audit intent, exact fact identity and recomputed scores', async () => {
  const { randomUUID } = await import('node:crypto');
  const { stageEntryScore } = await import(
    '../../../src/modules/entry-ledger/recalculation-batches.ts'
  );
  const { assertGenerationMatchesFacts } = await import(
    '../../../src/modules/entry-ledger/publication-rules.ts'
  );
  const id = randomUUID(),
    regionId = randomUUID(),
    timestamp = new Date();
  const fact = {
    _id: id,
    entryId: id,
    teamId: 'TONE',
    regionId,
    seasonId: randomUUID(),
    schemaVersion: 1 as const,
    workoutReference: {
      aoId: randomUUID(),
      localDate: '2026-11-01',
      localStartTime: '05:30',
      timezone: 'UTC',
      offset: '+00:00',
      startAtUtc: timestamp,
    },
    temperatureF: 20,
    paxUserIds: ['UPAX'],
    sourceQUserIds: [],
    pointsPerPax: 2,
    scoringPolicyId: randomUUID(),
    scoringPolicyRevision: 1,
    generationId: 'old',
    status: 'archived' as const,
    version: 7,
    createdBy: 'UADMIN',
    updatedBy: 'UADMIN',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  const policy = {
    _id: randomUUID(),
    teamId: 'TONE',
    regionId,
    revision: 2,
    bands: [{ minF: -40, maxF: 120, points: 4 }],
    authorUserId: 'UADMIN',
    createdAt: timestamp,
    basePolicyId: fact.scoringPolicyId,
    basePolicyRevision: 1,
  };
  const op = {
    _id: randomUUID(),
    desiredPolicy: policy,
    confirmedBy: 'UADMIN',
    reason: 'Reviewed',
  };
  const generationId = randomUUID();
  const { buildRefreshJobs, refreshSchema } = await import(
    '../../../src/modules/entry-ledger/generation-refreshes.ts'
  );
  const refresh = {
    teamId: fact.teamId,
    regionId,
    seasonId: fact.seasonId,
    operationId: op._id,
    phase: 'published' as const,
    generationId,
    actorUserId: 'UADMIN',
    status: 'pending' as const,
    createdAt: timestamp,
  };
  const job = buildRefreshJobs([fact], refresh)[0];
  assert.equal(job.desiredRevision, 7);
  assert.equal(job.desiredGenerationId, generationId);
  assert.equal(job.destination, undefined);
  assert.deepEqual(buildRefreshJobs([fact], refresh)[0], job);
  assert.notEqual(
    buildRefreshJobs([fact], { ...refresh, phase: 'completed' })[0].operationKey,
    job.operationKey,
  );
  const lifecycle = refreshSchema.parse({
    ...refresh,
    phase: 'season-state',
    generationId: undefined,
  });
  const lifecycleJob = buildRefreshJobs([fact], lifecycle)[0];
  assert.match(lifecycleJob.operationKey, /^season:/);
  assert.equal(lifecycleJob.desiredGenerationId, undefined);
  assert.equal(lifecycleJob.desiredRevision, fact.version);
  assert.equal(refreshSchema.safeParse({ ...refresh, generationId: undefined }).success, false);
  assert.throws(() => buildRefreshJobs([{ ...fact, teamId: 'TTWO' }], refresh), /TENANT_MISMATCH/);
  assert.throws(
    () => buildRefreshJobs([{ ...fact, regionId: randomUUID() }], refresh),
    /TENANT_MISMATCH/,
  );
  assert.throws(
    () => buildRefreshJobs([{ ...fact, seasonId: randomUUID() }], refresh),
    /TENANT_MISMATCH/,
  );
  const staged = stageEntryScore(
    fact,
    policy,
    { operationId: op._id, generationId, actorUserId: op.confirmedBy, reason: op.reason },
    timestamp,
  );
  const validate = (entries = [fact], scores = [staged.score], revisions = [staged.revision]) =>
    assertGenerationMatchesFacts(entries, scores, revisions, op, generationId);
  assert.doesNotThrow(() => validate());
  assert.throws(() => validate([fact], [], [staged.revision]), /INCOMPLETE/);
  assert.throws(
    () => validate([fact, fact], [staged.score, staged.score], [staged.revision, staged.revision]),
    /INCOMPLETE/,
  );
  assert.throws(() => validate([{ ...fact, entryId: randomUUID() }]), /INCOMPLETE/);
  assert.throws(() => validate([{ ...fact, version: 8 }]), /FACTS_CHANGED/);
  assert.throws(() => validate([{ ...fact, status: 'active' as never }]), /FACTS_CHANGED/);
  assert.throws(() => validate([fact], [{ ...staged.score, pointsPerPax: 3 }]), /FACTS_CHANGED/);
  assert.throws(
    () => validate([fact], [staged.score], [{ ...staged.revision, reason: 'Unreviewed' }]),
    /FACTS_CHANGED/,
  );
  assert.throws(
    () =>
      validate(
        [fact],
        [staged.score],
        [{ ...staged.revision, after: { ...staged.revision.after, paxUserIds: ['UOTHER'] } }],
      ),
    /FACTS_CHANGED/,
  );
});
