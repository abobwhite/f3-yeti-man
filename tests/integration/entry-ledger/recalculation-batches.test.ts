import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { entrySchema } from '../../../src/modules/entry-ledger/entry-repository.ts';
import { stageEntryScore } from '../../../src/modules/entry-ledger/recalculation-batches.ts';
import { createScoringRecalculations } from '../../../src/modules/entry-ledger/scoring-recalculations.ts';
import { fenceOpenSeasons } from '../../../src/modules/entry-ledger/season-fence.ts';
import { createSeasonRepository } from '../../../src/modules/entry-ledger/season-repository.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

const reason = 'Reviewed scoring change';
test('real process interruption after multiple checkpoints resumes without duplicate projections or audit and preserves published history', async () => {
  const s = await recalculationDatabase();
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const before = await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray();
    const oldScores = await s.db
      .collection('entryScoreGenerations')
      .find({})
      .sort({ entryId: 1 })
      .toArray();
    const oldPolicies = await s.db.collection('scoringPolicies').find({}).toArray();
    const locked = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'locked',
        label: 'Locked',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        timezone: 'UTC',
      },
      undefined,
      'locked-create',
      'Create',
    );
    const template = entrySchema.parse(before[0]),
      id = randomUUID();
    const lockedEntry = {
      ...template,
      _id: id,
      entryId: id,
      seasonId: locked.seasonId,
      status: 'active' as const,
      workoutReference: { ...template.workoutReference, localDate: '2026-10-01' },
    };
    await s.db.collection('entries').insertOne(lockedEntry);
    await s.seasons.setSeasonLock(s.context, locked.seasonId, true, 1, 'lock', 'Lock');
    // Creating/locking a season invalidates the earlier preview; a fresh reviewed snapshot is required.
    const preview = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
    await s.previews.review(s.context, preview._id);
    const provider = s.recalculations(),
      op = await provider.start(s.context, preview._id, reason, 'apply');
    assert.equal((await provider.start(s.context, preview._id, reason, 'apply'))._id, op._id);
    await assert.rejects(
      provider.start(s.context, preview._id, 'Different reason', 'apply'),
      /OPERATION_CONFLICT/,
    );
    child = spawn(
      process.execPath,
      ['tests/fixtures/recalculation-worker.ts', s.harness.uri, s.db.databaseName, op._id],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const worker = child;
    let output = '';
    await new Promise<void>((resolve, reject) => {
      worker.stdout?.on('data', (chunk) => {
        output += chunk;
        if (output.includes('checkpoints-committed')) resolve();
      });
      worker.on('error', reject);
      worker.on('exit', (code, signal) => {
        if (!output.includes('checkpoints-committed'))
          reject(new Error(`Worker failed ${code}/${signal}`));
      });
    });
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    assert.equal((await exited)[1], 'SIGKILL');
    child = undefined;
    assert.equal((await provider.get(s.context, op._id)).seasons[0]?.stagedCount, 4);
    const recovered = s.recalculations();
    await Promise.all([
      recovered.stageNext(s.context, op._id, 2),
      recovered.stageNext(s.context, op._id, 2),
    ]);
    let result = await recovered.get(s.context, op._id);
    while (result.status !== 'staged') result = await recovered.stageNext(s.context, op._id, 2);
    assert.equal(result.seasons[0]?.stagedCount, 7);
    const projections = await s.db
      .collection('entryScoreGenerations')
      .find({ operationId: op._id })
      .toArray();
    assert.deepEqual(
      await s.db
        .collection('entryScoreGenerations')
        .find({ operationId: { $exists: false } })
        .sort({ entryId: 1 })
        .toArray(),
      oldScores,
    );
    assert.deepEqual(await s.db.collection('scoringPolicies').find({}).toArray(), oldPolicies);
    assert.equal(projections.length, 7);
    assert.ok(
      projections.every((p) => p.pointsPerPax === 4 && p.factVersion === 1 && p.state === 'staged'),
    );
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ operationId: op._id }),
      7,
    );
    assert.deepEqual(
      await s.db
        .collection('entries')
        .find({ seasonId: s.seasonId })
        .sort({ entryId: 1 })
        .toArray(),
      before,
    );
    assert.deepEqual(await s.db.collection('entries').findOne({ _id: id }), lockedEntry);
    assert.equal(
      await s.db
        .collection('entryScoreGenerations')
        .countDocuments({ operationId: op._id, seasonId: locked.seasonId }),
      0,
    );
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringUpdate?.status,
      'staged',
    );
    assert.equal(
      (await s.seasons.listSeasons(s.context)).find((x) => x.seasonId === s.seasonId)
        ?.pendingScoringOperationId,
      op._id,
    );
    await recovered.stageNext(s.context, op._id, 2);
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ operationId: op._id }),
      7,
    );
    const audit = await s.db
      .collection('scoringRecalculationRevisions')
      .findOne({ 'before.status': 'archived' });
    assert.equal(audit?.after.status, 'archived');
    assert.equal(audit?.actorUserId, 'UADMIN');
    assert.equal(audit?.reason, reason);
    const summary = await s.entries.getSummaryState(s.context, before[0].entryId);
    assert.equal(summary.entry.pointsPerPax, 2);
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    assert.match(
      (await s.configuration.getSetupStatus(s.context)).warnings[0] ?? '',
      new RegExp(op._id),
    );
  } finally {
    child?.kill('SIGKILL');
    await s.harness.close();
  }
});

test('batch transaction rolls back partial projection/audit writes, persists error and resumes same operation', async () => {
  const s = await recalculationDatabase(3);
  try {
    const provider = s.recalculations(),
      op = await provider.start(s.context, s.proposal._id, reason, 'error');
    const entries = (await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray()).map(
      (e) => entrySchema.parse(e),
    );
    assert.ok(entries[1]);
    assert.ok(op.seasons[0]);
    // A duplicate audit key deliberately faults the second write in an isolated test transaction.
    const seeded = stageEntryScore(
      entries[1],
      op.desiredPolicy,
      {
        operationId: op._id,
        generationId: op.seasons[0].generationId,
        actorUserId: 'UADMIN',
        reason,
      },
      new Date(),
    );
    await s.db.collection('scoringRecalculationRevisions').insertOne(seeded.revision);
    await assert.rejects(provider.stageNext(s.context, op._id, 2));
    assert.equal(
      await s.db.collection('entryScoreGenerations').countDocuments({ operationId: op._id }),
      0,
    );
    const failed = await provider.get(s.context, op._id);
    assert.equal(failed.status, 'error');
    assert.equal(failed.seasons[0]?.stagedCount, 0);
    await assert.rejects(provider.stageNext(s.context, op._id), /RESUME_REQUIRED/);
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringUpdate?.status,
      'error',
    );
    await s.db.collection('scoringRecalculationRevisions').deleteOne({
      _id: (await s.db.collection('scoringRecalculationRevisions').findOne({ operationId: op._id }))
        ?._id,
    });
    await provider.resume(s.context, op._id);
    assert.equal((await provider.get(s.context, op._id)).retryCount, 1);
    assert.equal((await provider.stageNext(s.context, op._id, 500)).status, 'staged');
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ operationId: op._id }),
      3,
    );
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 3);
  } finally {
    await s.harness.close();
  }
});

test('activation fences all mutation paths, additional policy activation and season creation/reopen; reads show old generation', async () => {
  const s = await recalculationDatabase(1);
  try {
    const locked = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'past',
        label: 'Past',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        timezone: 'UTC',
      },
      undefined,
      'create',
      'Create',
    );
    await s.seasons.setSeasonLock(s.context, locked.seasonId, true, 1, 'lock', 'Lock');
    const preview = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
    await s.previews.review(s.context, preview._id);
    const provider = s.recalculations(),
      op = await provider.start(s.context, preview._id, reason, 'fences');
    await assert.rejects(
      s.entries.saveEntry(
        s.context,
        { ...s.input, reference: { ...s.input.reference, localStartTime: '06:00' } },
        0,
        1,
        'new-entry',
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.seasons.setSeasonLock(s.context, s.seasonId, true, 1, 'later-lock', 'Lock'),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.seasons.setSeasonLock(s.context, locked.seasonId, false, 2, 'reopen', 'Reopen'),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.seasons.configureSeason(
        s.context,
        {
          selector: 'new',
          label: 'New',
          startDate: '2027-01-01',
          endDate: '2027-01-31',
          timezone: 'UTC',
        },
        undefined,
        'new-season',
        'New',
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(provider.start(s.context, preview._id, reason, 'second-operation'));
    const configuration = await s.configuration.rawConfiguration(s.context);
    assert.ok(configuration);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.configuration.persistConfiguration(s.context, configuration, 1, session),
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, async (session) => {
        await fenceOpenSeasons(
          createSeasonRepository(s.db),
          s.context,
          [s.seasonId],
          session,
          async () => {},
        );
        await s.db
          .collection('entries')
          .updateMany({ seasonId: s.seasonId }, { $set: { status: 'active' } }, { session });
      }),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    assert.equal((await provider.get(s.context, op._id)).status, 'staging');
  } finally {
    await s.harness.close();
  }
});

test('unreviewed/stale previews and revoked or foreign actors cannot capture or advance a generation', async () => {
  const s = await recalculationDatabase(1);
  try {
    const provider = s.recalculations();
    const unreviewed = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
    await assert.rejects(
      provider.start(s.context, unreviewed._id, reason, 'unreviewed'),
      /REVIEW_REQUIRED/,
    );
    await assert.rejects(provider.start(s.other, s.proposal._id, reason, 'nonadmin'), /FORBIDDEN/);
    const op = await provider.start(s.context, s.proposal._id, reason, 'allowed');
    await s.db
      .collection('regions')
      .updateOne({ _id: 'TONE' }, { $set: { adminUserIds: ['UOTHER'] } });
    await assert.rejects(provider.stageNext(s.context, op._id), /FORBIDDEN/);
    await assert.rejects(provider.get(s.context, op._id), /FORBIDDEN/);
    assert.equal((await provider.stageNext(s.other, op._id)).status, 'staged');
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UOTHER',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    await assert.rejects(provider.get(foreign, op._id), /NOT_FOUND/);
    assert.equal(
      await s.db.collection('entryScoreGenerations').countDocuments({ operationId: op._id }),
      1,
    );
  } finally {
    await s.harness.close();
  }
});

test('activation races with edit, archive, season creation and reopen commit at most one reviewed outcome', async () => {
  for (const kind of ['edit', 'archive', 'create', 'reopen']) {
    const s = await recalculationDatabase(2);
    try {
      const locked = await s.seasons.configureSeason(
        s.context,
        {
          selector: 'past',
          label: 'Past',
          startDate: '2026-10-01',
          endDate: '2026-10-31',
          timezone: 'UTC',
        },
        undefined,
        'past',
        'Create',
      );
      await s.seasons.setSeasonLock(s.context, locked.seasonId, true, 1, 'lock', 'Lock');
      const preview = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
      await s.previews.review(s.context, preview._id);
      const active = await s.db.collection('entries').findOne({ status: 'active' });
      assert.ok(active);
      const compete = () =>
        kind === 'edit'
          ? s.entries.saveEntry(
              s.context,
              {
                ...s.input,
                entryId: active.entryId,
                reference: {
                  ...s.input.reference,
                  localStartTime: active.workoutReference.localStartTime,
                },
                temperatureF: '0',
              },
              1,
              1,
              'edit',
            )
          : kind === 'archive'
            ? s.contexts.withAdminCommit(s.context, async (session) => {
                await fenceOpenSeasons(
                  createSeasonRepository(s.db),
                  s.context,
                  [s.seasonId],
                  session,
                  async () => {},
                );
                await s.db
                  .collection('entries')
                  .updateOne(
                    { _id: active._id, version: 1 },
                    { $set: { status: 'archived' }, $inc: { version: 1 } },
                    { session },
                  );
              })
            : kind === 'create'
              ? s.seasons.configureSeason(
                  s.context,
                  {
                    selector: 'future',
                    label: 'Future',
                    startDate: '2027-01-01',
                    endDate: '2027-01-31',
                    timezone: 'UTC',
                  },
                  undefined,
                  'future',
                  'Create',
                )
              : s.seasons.setSeasonLock(s.context, locked.seasonId, false, 2, 'reopen', 'Reopen');
      const outcomes = await Promise.allSettled([
        s.recalculations().start(s.context, preview._id, reason, 'race'),
        compete(),
      ]);
      assert.equal(outcomes.filter((x) => x.status === 'fulfilled').length, 1, kind);
      if (outcomes[0].status === 'fulfilled') {
        assert.equal(outcomes[1].status, 'rejected');
        assert.equal((await s.db.collection('entries').findOne({ _id: active._id }))?.version, 1);
        assert.equal((await s.seasons.getSeason(s.context, 'past'))?.locked, true);
      } else {
        assert.equal(await s.db.collection('scoringRecalculations').countDocuments({}), 0);
        assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringUpdate, undefined);
      }
    } finally {
      await s.harness.close();
    }
  }
});

test('empty open and fully locked catalogs stage no rows while retaining publication fences', async () => {
  for (const locked of [false, true]) {
    const s = await recalculationDatabase(0);
    try {
      if (locked) await s.seasons.setSeasonLock(s.context, s.seasonId, true, 1, 'lock', 'Lock');
      const preview = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
      await s.previews.review(s.context, preview._id);
      const provider = s.recalculations(),
        op = await provider.start(s.context, preview._id, reason, 'empty');
      assert.equal((await provider.stageNext(s.context, op._id)).status, 'staged');
      assert.equal(
        await s.db.collection('entryScoreGenerations').countDocuments({ operationId: op._id }),
        0,
      );
      assert.equal(
        (await s.configuration.rawConfiguration(s.context))?.scoringUpdate?.operationId,
        op._id,
      );
    } finally {
      await s.harness.close();
    }
  }
});

test('concurrent staging gives a committing worker time to release authorization fences without exhausting rapid retries', async () => {
  const s = await recalculationDatabase(4);
  let release = () => {};
  try {
    const op = await s.recalculations().start(s.context, s.proposal._id, reason, 'contention');
    let started = () => {};
    const held = new Promise<void>((resolve) => {
      started = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    const provider = createScoringRecalculations({
      db: s.db,
      configuration: s.configuration,
      previews: s.previews,
      contexts: {
        ...s.contexts,
        withAdminCommit: (context, action, limits) =>
          s.contexts.withAdminCommit(
            context,
            async (session) => {
              if (first) {
                first = false;
                started();
                await hold;
              }
              return action(session);
            },
            limits,
          ),
      },
    });
    const winner = provider.stageNext(s.context, op._id, 2);
    await held; // The first transaction owns both authorization fences.
    const contender = provider.stageNext(s.context, op._id, 2);
    // Attach both outcomes before holding the fence to avoid unhandled rejections in RED.
    const outcomes = Promise.allSettled([winner, contender]);
    await delay(150);
    release();
    const results = await outcomes;
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      assert.equal(result.status, 'fulfilled');
    }
    const finished = await provider.get(s.context, op._id);
    assert.equal(finished.status, 'staged');
    assert.equal(finished.seasons[0]?.stagedCount, 4);
    assert.equal(finished.retryCount, 0);
    assert.equal(finished.errorCode, undefined);
    assert.equal(
      await s.db.collection('entryScoreGenerations').countDocuments({ operationId: op._id }),
      4,
    );
    assert.equal(
      await s.db
        .collection('scoringRecalculationRevisions')
        .countDocuments({ operationId: op._id }),
      4,
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringUpdate?.status,
      'staged',
    );
  } finally {
    release();
    await s.harness.close();
  }
});
