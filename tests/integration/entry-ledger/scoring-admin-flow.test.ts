import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import {
  createScoringActivationJobs,
  provisionScoringActivationJobIndexes,
} from '../../../src/modules/entry-ledger/scoring-activation-jobs.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

async function setup(count = 4, failHome = false) {
  const s = await recalculationDatabase(count);
  await provisionScoringActivationJobIndexes(s.db);
  s.seasons.registerConfigurationReader(s.configuration.rawConfiguration);
  const recalculations = s.recalculations();
  const publication = createGenerationPublication({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
  });
  const notices: string[] = [];
  const jobs = createScoringActivationJobs({
    db: s.db,
    appId: 'AAPP',
    contexts: s.contexts,
    operations: s.operations,
    previews: s.previews,
    recalculations,
    publication,
    async publishOutcome(_c, notice) {
      notices.push(notice);
      if (failHome) throw new Error('HOME_DELIVERY_FAILED');
    },
  });
  let faultyCatchup = false;
  s.seasons.registerUnlockCatchup(async (c, season, session, reason, key) => {
    if (faultyCatchup) return randomUUID();
    const op = await recalculations.startUnlockCatchup(c, season, session, reason, key);
    await jobs.enqueueOperation(c, op, session);
    return op._id;
  });
  async function advance() {
    const job = await s.operations.claim(new Date(), 30000, 5);
    assert.ok(job);
    const result = await jobs.worker(job);
    await s.operations.finish(job, result);
    assert.equal(result.status, 'succeeded', result.resultCode);
  }
  async function drain() {
    for (let i = 0; i < 120; i++) {
      if (!(await s.db.collection('operationalJobs').findOne({ status: 'pending' }))) return;
      await advance();
    }
    assert.fail('Scoring jobs failed to drain');
  }
  return {
    ...s,
    jobs,
    recalculations,
    publication,
    advance,
    drain,
    notices,
    setFaultyCatchup(value: boolean) {
      faultyCatchup = value;
    },
  };
}

test('queued activation stages and publishes with restart-safe bounded jobs and rejects cancellation/stale authorization', async () => {
  const s = await setup(7, true);
  try {
    const before = await s.db.collection('entries').find({}).toArray();
    await assert.rejects(
      s.jobs.queueActivation(s.other, {
        requestId: 'unauthorized',
        previewId: s.proposal._id,
        reason: 'No access',
      }),
      /FORBIDDEN/,
    );
    const cancelled = await s.previews.propose(s.context, [{ minF: -40, maxF: 120, points: 1 }], 1);
    await s.previews.cancel(s.context, cancelled._id);
    await s.jobs.queueActivation(s.context, {
      requestId: 'cancelled',
      previewId: cancelled._id,
      reason: 'Cancelled',
    });
    const bad = await s.operations.claim();
    assert.ok(bad);
    const denied = await s.jobs.worker(bad);
    assert.equal(denied.status, 'failed');
    await s.operations.finish(bad, denied);
    assert.equal(await s.db.collection('scoringRecalculations').countDocuments({}), 0);
    await s.jobs.queueActivation(s.context, {
      requestId: 'activate',
      previewId: s.proposal._id,
      reason: 'Reviewed change',
    });
    await s.advance();
    const pending = await s.jobs.latestOperation(s.context);
    assert.ok(pending);
    assert.notEqual(pending.status, 'completed');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
    await assert.rejects(
      s.entries.saveEntry(
        s.context,
        { ...s.input, reference: { ...s.input.reference, localStartTime: '09:00' } },
        0,
        1,
        'fenced',
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await s.drain();
    const done = await s.jobs.latestOperation(s.context);
    assert.equal(done?.status, 'completed');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 2);
    assert.equal(
      (await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId })).entries[0]
        ?.pointsPerPax,
      4,
    );
    assert.deepEqual(await s.db.collection('entries').find({}).toArray(), before);
    assert.equal(s.notices.length, 1);
  } finally {
    await s.harness.close();
  }
});

test('explicit outdated unlock previews impact, audits unlock and fences until same-policy catchup completes', async () => {
  const s = await setup();
  try {
    const original = await s.seasons.getSeason(s.context, 'test');
    assert.ok(original);
    const locked = await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      true,
      original.version,
      'lock',
      'Final scores',
    );
    const before = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId });
    const proposal = await s.previews.propose(s.context, [{ minF: -40, maxF: 120, points: 5 }], 1);
    await s.jobs.queueActivation(s.context, {
      requestId: 'regional',
      previewId: proposal._id,
      reason: 'New policy',
    });
    await s.drain();
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    assert.equal((await s.seasons.getSeason(s.context, 'test'))?.locked, true);
    assert.equal(
      (await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId })).entries[0]
        ?.pointsPerPax,
      before.entries[0]?.pointsPerPax,
    );
    await assert.rejects(
      s.seasons.setSeasonLock(
        s.context,
        s.seasonId,
        false,
        locked.version,
        'direct',
        'Missing review',
      ),
      /CATCHUP_REQUIRED/,
    );
    const preview = await s.seasons.previewSeasonLock(s.context, s.seasonId, false);
    assert.equal(preview.catchupRequired, true);
    assert.equal(preview.catchupImpact?.oldTotal, 6);
    assert.equal(preview.catchupImpact?.newTotal, 15);
    assert.equal(
      (await s.seasons.inspectSeasonLockPreview(s.context, preview.previewId)).catchupImpact
        ?.retainedEntries,
      4,
    );
    const cancelled = await s.seasons.previewSeasonLock(s.context, s.seasonId, false);
    await s.seasons.cancelSeasonLock(s.context, cancelled.previewId);
    await assert.rejects(s.seasons.confirmSeasonLock(s.context, cancelled.previewId, 'Cancelled'));
    s.setFaultyCatchup(true);
    await assert.rejects(
      s.seasons.confirmSeasonLock(s.context, preview.previewId, 'Faulty hook must fail closed'),
      /CATCHUP_REQUIRED/,
    );
    assert.equal((await s.seasons.getSeason(s.context, 'test'))?.locked, true);
    assert.equal(await s.db.collection('seasonAudit').countDocuments({ action: 'unlock' }), 0);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringUpdate, undefined);
    s.setFaultyCatchup(false);
    const opened = await s.seasons.confirmSeasonLock(
      s.context,
      preview.previewId,
      'Explicit current-policy catchup',
    );
    assert.equal(opened.locked, false);
    assert.ok(opened.pendingScoringOperationId);
    const catchup = await s.recalculations.get(s.context, opened.pendingScoringOperationId);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.configuration.completeScoringCatchup(
          s.context,
          catchup._id,
          config.revision,
          { ...catchup.desiredPolicy, bands: [{ minF: -40, maxF: 120, points: 99 }] },
          session,
        ),
      ),
      /SCORING_UPDATE_OPERATION_CONFLICT/,
    );
    assert.ok((await s.configuration.rawConfiguration(s.context))?.scoringUpdate);

    await assert.rejects(
      s.seasons.setSeasonLock(s.context, s.seasonId, true, opened.version, 'relock', 'Too soon'),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    assert.equal(
      (await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId })).pending,
      true,
    );
    await s.drain();
    const completedConfig = await s.configuration.rawConfiguration(s.context);
    assert.equal(completedConfig?.revision, config.revision + 1);
    assert.equal(completedConfig?.scoringPolicyId, config.scoringPolicyId);
    assert.equal(completedConfig?.scoringPolicyRevision, config.scoringPolicyRevision);
    assert.equal(completedConfig?.scoringUpdate, undefined);
    assert.equal(
      (await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId })).entries[0]
        ?.pointsPerPax,
      5,
    );
    assert.equal(
      await s.db
        .collection('seasonAudit')
        .countDocuments({ action: 'unlock', reason: 'Explicit current-policy catchup' }),
      1,
    );
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 2);
    const current = await s.seasons.getSeason(s.context, 'test');
    assert.ok(current);
    assert.equal(
      (
        await s.seasons.setSeasonLock(
          s.context,
          s.seasonId,
          true,
          current.version,
          'relock-done',
          'Completed',
        )
      ).locked,
      true,
    );
  } finally {
    await s.harness.close();
  }
});

test('a different current app admin recovers an interrupted checkpoint and continuation uses renewed authorization', async () => {
  const s = await setup(7);
  try {
    const op = await s.recalculations.start(
      s.context,
      s.proposal._id,
      'Authorized original confirmation',
      'interrupted',
    );
    const checkpoint = await s.recalculations.stageNext(s.context, op._id, 2);
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.jobs.enqueueOperation(s.context, checkpoint, session),
    );
    // Isolated role fixture: the original confirmer loses independent app designation.
    await s.db
      .collection('regions')
      .updateOne(
        { teamId: s.context.teamId, regionId: s.context.regionId },
        { $set: { adminUserIds: ['UOTHER'] } },
      );
    const oldJob = await s.operations.claim();
    assert.ok(oldJob);
    const denied = await s.jobs.worker(oldJob);
    assert.equal(denied.status, 'failed');
    await s.operations.finish(oldJob, denied);
    await assert.rejects(s.recalculations.get(s.context, op._id), /FORBIDDEN/);
    await s.jobs.queueResume(s.other, { requestId: 'renewed-admin-resume', operationId: op._id });
    await s.drain();
    const done = await s.jobs.latestOperation(s.other);
    assert.equal(done?.status, 'completed');
    assert.equal(done?.retryCount, 0);
    assert.equal(done?.confirmedBy, s.context.actorUserId);
    assert.equal(done?.completedBy, s.other.actorUserId);
    assert.equal(
      await s.db
        .collection('scoringPublications')
        .countDocuments({ actorUserId: s.other.actorUserId }),
      1,
    );
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ actorUserId: s.context.actorUserId }),
      7,
    );
  } finally {
    await s.harness.close();
  }
});

test('publication failure stays fenced and explicit resume completes without duplicate scores or audit', async () => {
  const s = await setup();
  try {
    await s.jobs.queueActivation(s.context, {
      requestId: 'failure-flow',
      previewId: s.proposal._id,
      reason: 'Failure and recovery',
    });
    await s.advance();
    const op = await s.jobs.latestOperation(s.context);
    assert.ok(op);
    assert.equal(op.status, 'staged');
    const score = await s.db
      .collection('entryScoreGenerations')
      .findOne({ generationId: op.seasons[0]?.generationId });
    assert.ok(score);
    await s.db
      .collection('entryScoreGenerations')
      .updateOne({ _id: score._id }, { $set: { pointsPerPax: 99 } });
    const job = await s.operations.claim();
    assert.ok(job);
    const failed = await s.jobs.worker(job);
    assert.equal(failed.status, 'failed');
    await s.operations.finish(job, failed);
    assert.equal((await s.jobs.latestOperation(s.context))?.status, 'error');
    assert.ok((await s.configuration.rawConfiguration(s.context))?.scoringUpdate);
    await s.db
      .collection('entryScoreGenerations')
      .updateOne({ _id: score._id }, { $set: { pointsPerPax: score.pointsPerPax } });
    await s.jobs.queueResume(s.context, { requestId: 'explicit-resume', operationId: op._id });
    await s.drain();
    assert.equal((await s.jobs.latestOperation(s.context))?.retryCount, 1);
    assert.equal((await s.jobs.latestOperation(s.context))?.status, 'completed');
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ operationId: op._id }),
      4,
    );
    assert.equal(
      await s.db.collection('scoringPublications').countDocuments({ operationId: op._id }),
      1,
    );
  } finally {
    await s.harness.close();
  }
});

test('two configured tenants advance independently and foreign operation/season previews cannot cross tenant fences', async () => {
  const s = await setup();
  try {
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const otherTenant = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const localSlack = {
      users: {
        async info({ user }: { user: string }) {
          return {
            ok: true,
            user: { id: user, team_id: 'TTWO', deleted: false, is_bot: false, is_app_user: false },
          };
        },
      },
      conversations: {
        ...s.slack.conversations,
        async info({ channel }: { channel: string }) {
          return {
            ok: true,
            channel: {
              id: channel,
              name: 'local-other',
              context_team_id: 'TTWO',
              is_channel: true,
              is_private: false,
              is_ext_shared: false,
              is_pending_ext_shared: false,
              is_shared: false,
              is_member: true,
            },
          };
        },
      },
    };
    const independent = {
      ...s.config,
      f3NationRegionId: 11,
      regionName: 'Independent region',
      aos: s.config.aos.map((a) => ({ ...a, f3NationAoId: (a.f3NationAoId ?? 20) + 100 })),
    };
    s.directory.set(independent);
    await s.configuration.confirmInitialSetup(otherTenant, independent, localSlack);
    await s.seasons.configureSeason(
      otherTenant,
      {
        selector: 'other',
        label: 'Other tenant',
        timezone: 'UTC',
        startDate: '2026-11-01',
        endDate: '2026-12-31',
      },
      undefined,
      'other-season',
      'Independent season',
    );
    const first = await s.recalculations.start(
      s.context,
      s.proposal._id,
      'First tenant pending',
      'first-pending',
    );
    const seal = await s.configuration.rawConfiguration(s.context);
    await assert.rejects(s.recalculations.get(otherTenant, first._id), /RECALCULATION_NOT_FOUND/);
    const lockPreview = await s.seasons.previewSeasonLock(s.context, s.seasonId, true);
    await assert.rejects(s.seasons.inspectSeasonLockPreview(otherTenant, lockPreview.previewId));
    await s.jobs.queueResume(otherTenant, { requestId: 'foreign-resume', operationId: first._id });
    const foreignJob = await s.operations.claim();
    assert.ok(foreignJob);
    const rejected = await s.jobs.worker(foreignJob);
    assert.equal(rejected.status, 'failed');
    await s.operations.finish(foreignJob, rejected);
    const secondPreview = await s.previews.propose(
      otherTenant,
      [{ minF: -40, maxF: 120, points: 0 }],
      1,
    );
    await s.jobs.queueActivation(otherTenant, {
      requestId: 'other-activation',
      previewId: secondPreview._id,
      reason: 'Independent scoring',
    });
    await s.drain();
    assert.equal((await s.jobs.latestOperation(otherTenant))?.status, 'completed');
    assert.equal((await s.configuration.rawConfiguration(otherTenant))?.revision, 2);
    assert.equal((await s.recalculations.get(s.context, first._id)).status, 'staging');
    assert.deepEqual(await s.configuration.rawConfiguration(s.context), seal);
    assert.equal(
      await s.db.collection('scoringPublications').countDocuments({ teamId: 'TONE' }),
      0,
    );
    assert.equal(
      await s.db
        .collection('entryScoreGenerations')
        .countDocuments({ teamId: 'TONE', generationId: first.seasons[0]?.generationId }),
      0,
    );
  } finally {
    await s.harness.close();
  }
});
