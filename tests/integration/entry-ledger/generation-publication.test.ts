import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BSON } from 'mongodb';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import { scoringImpact } from '../../../src/modules/entry-ledger/scoring-preview-rules.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

async function staged(
  s: Awaited<ReturnType<typeof recalculationDatabase>>,
  previewId = s.proposal._id,
) {
  const provider = s.recalculations();
  let op = await provider.start(s.context, previewId, 'Reviewed generation', 'apply');
  while (op.status !== 'staged') op = await provider.stageNext(s.context, op._id, 2);
  return op;
}
function publisher(s: Awaited<ReturnType<typeof recalculationDatabase>>) {
  return createGenerationPublication({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
  });
}
test('publication resolves current facts, invalidates pagination, preserves history and writes subsequent saves in the published generation', async () => {
  const s = await recalculationDatabase(4);
  try {
    const before = await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray();
    const old = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId, limit: 2 });
    assert.equal(old.entries.length, 2);
    assert.equal(old.shareable, true);
    const op = await staged(s);
    const pending = await s.entries.readPublishedPage(s.context, {
      seasonId: s.seasonId,
      limit: 2,
    });
    assert.equal(pending.pending, true);
    assert.equal(pending.shareable, false);
    assert.match(pending.warnings[0], /last complete/);
    await assert.rejects(s.entries.assertCurrentRead(s.context, pending.readId), /IN_PROGRESS/);
    await s.entries.assertCurrentRead(s.context, pending.readId, false);
    assert.ok(pending.entries.every((e) => e.pointsPerPax === 2));
    const done = await publisher(s).publishNext(s.context, op._id);
    assert.equal(done.status, 'completed');
    assert.equal(done.seasons[0]?.status, 'published');
    assert.equal((await publisher(s).publishNext(s.context, op._id)).version, done.version);
    assert.equal((await s.recalculations().stageNext(s.context, op._id)).status, 'completed');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringUpdate, undefined);
    await assert.rejects(
      s.entries.readPublishedPage(s.context, { cursor: old.nextCursor }),
      /REFRESH_REQUIRED/,
    );
    await assert.rejects(
      s.entries.readPublishedPage(s.context, { cursor: pending.nextCursor }),
      /REFRESH_REQUIRED/,
    );
    assert.deepEqual(
      await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray(),
      before,
    );
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 4);
    assert.equal(await s.db.collection('scoringPublications').countDocuments({}), 1);
    const page = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId, limit: 2 });
    const tail = await s.entries.readPublishedPage(s.context, { cursor: page.nextCursor });
    assert.equal(tail.generationId, page.generationId);
    assert.equal(new Set([...page.entries, ...tail.entries].map((e) => e.entryId)).size, 4);
    assert.ok(
      [...page.entries, ...tail.entries].every(
        (e) =>
          e.pointsPerPax === 4 &&
          e.version === 1 &&
          e.generationId === done.seasons[0]?.generationId,
      ),
    );
    await s.entries.assertCurrentRead(s.context, page.readId);
    await assert.rejects(
      s.entries.readPublishedPage(s.other, { cursor: page.nextCursor }),
      /REFRESH_REQUIRED/,
    );
    const active = [...page.entries, ...tail.entries].find((e) => e.status === 'active');
    assert.ok(active);
    assert.equal((await s.entries.getEntry(s.context, active.entryId)).pointsPerPax, 4);
    assert.equal(
      (await s.entries.findByWorkoutReference(s.context, active.workoutReference))?.pointsPerPax,
      4,
    );
    assert.equal((await s.entries.getSummaryState(s.context, active.entryId)).warnings.length, 0);
    const saved = await s.entries.saveEntry(
      s.context,
      {
        ...s.input,
        entryId: active.entryId,
        reference: { ...s.input.reference, localStartTime: active.workoutReference.localStartTime },
      },
      1,
      2,
      'modify-after',
    );
    const after = await s.entries.getEntry(s.context, saved.entryId);
    assert.equal(after.version, 2);
    assert.equal(after.generationId, page.generationId);
    const audit = await s.db.collection('entryRevisions').findOne({ operationKey: 'modify-after' });
    assert.equal(audit?.before.pointsPerPax, 4);
    assert.equal(
      await s.db.collection('entryScoreGenerations').countDocuments({
        entryId: after.entryId,
        factVersion: 2,
        generationId: page.generationId,
      }),
      1,
    );
    await assert.rejects(s.entries.assertCurrentRead(s.context, page.readId), /REFRESH_REQUIRED/);
    // A second change uses published scores as the preview/staging audit baseline, not cached fact fields.
    const second = await s.previews.propose(
      s.context,
      [{ minF: -40, maxF: 120, points: 0 }],
      2,
      'second-scoped-preview',
      s.seasonId,
    );
    assert.equal(second.seasons[0]?.impact.oldTotal, 12);
    await s.previews.review(s.context, second._id);
    let next = await s.recalculations().start(s.context, second._id, 'Second change', 'second');
    while (next.status !== 'staged') next = await s.recalculations().stageNext(s.context, next._id);
    assert.equal((await publisher(s).publishNext(s.context, next._id)).status, 'completed');
    assert.equal((await s.entries.getEntry(s.context, active.entryId)).pointsPerPax, 0);
    const created = await s.entries.saveEntry(
      s.context,
      {
        ...s.input,
        reference: { ...s.input.reference, localStartTime: '08:00' },
        source: { channelId: 'CAO', messageTs: '123.456', role: 'backblast', qUserIds: [] },
      },
      0,
      2,
      'new-after-publication',
    );
    const newEntry = await s.entries.getEntry(s.context, created.entryId);
    assert.equal(newEntry.generationId, next.seasons[0]?.generationId);
    assert.equal(newEntry.pointsPerPax, 0);
    assert.equal(
      (
        await s.entries.findBySource(s.context, {
          channelId: 'CAO',
          messageTs: '123.456',
          role: 'backblast',
        })
      )?.entryId,
      created.entryId,
    );
  } finally {
    await s.harness.close();
  }
});

test('incomplete and changed generations fail atomically, retain fences, and resume with the same operation', async () => {
  const s = await recalculationDatabase(2);
  try {
    const initial = await s
      .recalculations()
      .start(s.context, s.proposal._id, 'Reviewed generation', 'apply');
    await assert.rejects(publisher(s).publishNext(s.context, initial._id), /INCOMPLETE_GENERATION/);
    assert.equal((await s.recalculations().get(s.context, initial._id)).status, 'staging');
    const op = await staged(s);
    const scores = s.db.collection('entryScoreGenerations');
    const score = await scores.findOne({ operationId: op._id });
    assert.ok(score);
    await scores.deleteOne({ _id: score._id });
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /INCOMPLETE_GENERATION/);
    assert.equal(await s.db.collection('scoringPublications').countDocuments({}), 0);
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringUpdate?.status,
      'error',
    );
    await assert.rejects(
      s.entries.saveEntry(
        s.context,
        { ...s.input, reference: { ...s.input.reference, localStartTime: '08:00' } },
        0,
        1,
        'blocked',
      ),
      /IN_PROGRESS/,
    );
    await scores.insertOne(score);
    assert.equal((await s.recalculations().resume(s.context, op._id)).status, 'staged');
    await scores.updateOne({ _id: score._id }, { $set: { factVersion: 2 } });
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /FACTS_CHANGED/);
    await scores.updateOne({ _id: score._id }, { $set: { factVersion: 1 } });
    await s.recalculations().resume(s.context, op._id);
    assert.equal((await publisher(s).publishNext(s.context, op._id)).status, 'completed');
    // Pointer exists: no cached-field fallback when a published projection is missing.
    await scores.deleteOne({ _id: score._id });
    await assert.rejects(
      s.entries.getEntry(s.context, score.entryId),
      /PUBLISHED_SCORE_UNAVAILABLE/,
    );
  } finally {
    await s.harness.close();
  }
});

test('bounded refresh manifests recover with no duplicate intents and use generation plus fact version', async () => {
  const s = await recalculationDatabase(3);
  try {
    const op = await staged(s);
    await publisher(s).publishNext(s.context, op._id);
    const refresh = await s.entries.nextPublicationRefresh();
    assert.ok(refresh);
    assert.equal(await s.entries.queuePublicationRefresh(s.context, refresh, 1), 1);
    await Promise.all([
      s.entries.queuePublicationRefresh(s.context, refresh, 1),
      s.entries.queuePublicationRefresh(s.context, refresh, 1),
    ]);
    assert.equal(await s.entries.queuePublicationRefresh(s.context, refresh, 1), 0);
    const next = await s.entries.nextPublicationRefresh();
    assert.ok(next);
    await s.entries.queuePublicationRefresh(s.context, next);
    assert.equal(await s.entries.nextPublicationRefresh(), null);
    const jobs = await s.db
      .collection('messageOutbox')
      .find({ operationKey: { $regex: '^scoring:' } })
      .toArray();
    assert.equal(jobs.length, 6);
    assert.ok(
      jobs.every(
        (j) => j.desiredRevision === 1 && j.desiredGenerationId === op.seasons[0]?.generationId,
      ),
    );
    await assert.rejects(
      s.entries.queuePublicationRefresh(s.other, { ...refresh, operationId: randomUUID() }),
      /NOT_FOUND/,
    );
  } finally {
    await s.harness.close();
  }
});

test('season-by-season publication retains the regional fence; locked histories and tenant boundaries survive catalog/config races', async () => {
  const s = await recalculationDatabase(2);
  try {
    const extra = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'extra',
        label: 'Extra',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        timezone: 'UTC',
      },
      undefined,
      'extra',
      'Setup',
    );
    const locked = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'locked',
        label: 'Locked',
        startDate: '2026-09-01',
        endDate: '2026-09-30',
        timezone: 'UTC',
      },
      undefined,
      'locked',
      'Setup',
    );
    const template = await s.db.collection('entries').findOne({});
    assert.ok(template);
    const lockedId = randomUUID();
    const lockedEntry = {
      ...template,
      _id: lockedId,
      entryId: lockedId,
      seasonId: locked.seasonId,
      status: 'active',
      workoutReference: { ...template.workoutReference, localDate: '2026-09-01' },
    };
    await s.db.collection('entries').insertOne(lockedEntry);
    await s.seasons.setSeasonLock(s.context, locked.seasonId, true, 1, 'lock', 'Keep final');
    const lockedBefore = await s.db.collection('seasons').findOne({ seasonId: locked.seasonId });
    const preview = await s.previews.propose(s.context, s.proposal.policy.bands, 1);
    await s.previews.review(s.context, preview._id);
    const op = await staged(s, preview._id);
    const create = () =>
      s.seasons.configureSeason(
        s.context,
        {
          selector: 'new',
          label: 'New',
          startDate: '2026-08-01',
          endDate: '2026-08-31',
          timezone: 'UTC',
        },
        undefined,
        'new',
        'Setup',
      );
    const results = await Promise.allSettled([
      publisher(s).publishNext(s.context, op._id),
      create(),
      s.seasons.setSeasonLock(s.context, locked.seasonId, false, 2, 'unlock', 'Reopen'),
      s.configuration.confirmInitialSetup(s.context, s.config, s.slack, 1),
    ]);
    assert.equal(results[0]?.status, 'fulfilled');
    assert.ok(results.slice(1).every((r) => r.status === 'rejected'));
    const halfway = await s.recalculations().get(s.context, op._id);
    assert.equal(halfway.status, 'publishing');
    const finalHistory = await s.entries.readPublishedPage(s.context, {
      seasonId: locked.seasonId,
    });
    assert.equal(finalHistory.shareable, true);
    assert.equal(finalHistory.entries[0]?.pointsPerPax, 2);

    assert.equal(halfway.seasons.filter((p) => p.status === 'published').length, 1);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
    assert.ok(
      (await s.seasons.listSeasons(s.context))
        .filter((p) => !p.locked)
        .every((p) => p.pendingScoringOperationId === op._id),
    );
    await assert.rejects(publisher(s).publishNext(s.other, op._id), /FORBIDDEN/);
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    // Use the real context from a second installation, never a fabricated tenant object.
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const tenant = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await assert.rejects(publisher(s).publishNext(tenant, op._id), /NOT_FOUND/);
    const published = halfway.seasons.find((p) => p.status === 'published');
    assert.ok(published);
    await s.db
      .collection('seasons')
      .updateOne(
        { seasonId: published.seasonId },
        { $set: { 'publishedScoring.generationId': randomUUID() } },
      );
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /FACTS_CHANGED/);
    await s.db
      .collection('seasons')
      .updateOne(
        { seasonId: published.seasonId },
        { $set: { 'publishedScoring.generationId': published.generationId } },
      );
    assert.equal((await s.recalculations().resume(s.context, op._id)).status, 'publishing');
    await publisher(s).publishNext(foreign, op._id);
    assert.deepEqual(
      await s.db.collection('seasons').findOne({ seasonId: locked.seasonId }),
      lockedBefore,
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision,
      op.desiredPolicy.revision,
    );
    assert.equal(
      await s.db.collection('seasons').countDocuments({ pendingScoringOperationId: op._id }),
      0,
    );
    assert.equal(
      (await s.seasons.listSeasons(s.context)).find((x) => x.seasonId === extra.seasonId)
        ?.publishedScoring?.scoringPolicyRevision,
      op.desiredPolicy.revision,
    );
    assert.deepEqual(await s.db.collection('entries').findOne({ entryId: lockedId }), lockedEntry);
    assert.equal((await s.entries.getEntry(s.context, lockedId)).pointsPerPax, 2);
    await create();
  } finally {
    await s.harness.close();
  }
});

test('publication rejects omitted/reopened seasons and changed configuration seals without releasing any fence', async () => {
  const s = await recalculationDatabase(1);
  try {
    const op = await staged(s);
    const original = await s.db.collection('seasons').findOne({ seasonId: s.seasonId });
    const newId = randomUUID();
    await s.db
      .collection('seasons')
      .insertOne({ ...original, _id: newId, seasonId: newId, selector: 'omitted' });
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /CATALOG_CHANGED/);
    assert.equal(await s.db.collection('scoringPublications').countDocuments({}), 0);
    await s.db.collection('seasons').deleteOne({ seasonId: newId });
    await s.recalculations().resume(s.context, op._id);
    await s.db.collection('regionConfigurations').updateOne({}, { $inc: { revision: 1 } });
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /FACTS_CHANGED/);
    await s.db.collection('regionConfigurations').updateOne({}, { $inc: { revision: -1 } });
    await s.recalculations().resume(s.context, op._id);
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $inc: { mutationFence: 1 } });
    await assert.rejects(publisher(s).publishNext(s.context, op._id), /FACTS_CHANGED/);
    assert.equal(await s.db.collection('scoringPublications').countDocuments({}), 0);
    assert.ok((await s.configuration.rawConfiguration(s.context))?.scoringUpdate);
  } finally {
    await s.harness.close();
  }
});

test('published 39/40-point patch and positive-day changes exclude archived attendance', async () => {
  const s = await recalculationDatabase(2);
  try {
    const facts = await s.db.collection('entries').find({}).toArray();
    // Legitimate retained facts, including a version greater than one, are preserved by scoring.
    await s.db.collection('entries').updateOne({ _id: facts[1]._id }, { $set: { version: 7 } });
    const first = await s.previews.propose(s.context, [{ minF: -40, maxF: 120, points: 39 }], 1);
    await s.previews.review(s.context, first._id);
    const op = await staged(s, first._id);
    await publisher(s).publishNext(s.context, op._id);
    let page = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId });
    assert.equal(page.entries.find((x) => x.status === 'active')?.version, 7);
    const impact = scoringImpact(page.entries, [{ minF: -40, maxF: 120, points: 40 }]);
    assert.equal(impact.oldTotal, 39);
    assert.equal(impact.newTotal, 40);
    assert.equal(impact.pax[0]?.before.patch, false);
    assert.equal(impact.pax[0]?.after.patch, true);
    assert.equal(impact.pax[0]?.before.days, 1);
    assert.equal(impact.pax[0]?.after.days, 1);
    const second = await s.previews.propose(s.context, [{ minF: -40, maxF: 120, points: 40 }], 2);
    await s.previews.review(s.context, second._id);
    let next = await s
      .recalculations()
      .start(s.context, second._id, 'Patch threshold', 'threshold');
    while (next.status !== 'staged') next = await s.recalculations().stageNext(s.context, next._id);
    await publisher(s).publishNext(s.context, next._id);
    page = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId });
    assert.ok(page.entries.every((e) => e.pointsPerPax === 40));
    const zero = scoringImpact(page.entries, [{ minF: -40, maxF: 120, points: 0 }]);
    assert.equal(zero.oldTotal, 40);
    assert.equal(zero.pax[0]?.before.patch, true);
    assert.equal(zero.pax[0]?.after.days, 0);
    assert.equal(zero.pax[0]?.after.points, 0);
  } finally {
    await s.harness.close();
  }
});

for (const boundary of ['before', 'after'])
  test(`actual publisher SIGKILL ${boundary} commit recovers without partial visibility or duplicate effects`, async () => {
    const s = await recalculationDatabase(2);
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const op = await staged(s);
      child = spawn(
        process.execPath,
        [
          'tests/fixtures/publication-worker.ts',
          s.harness.uri,
          s.db.databaseName,
          op._id,
          boundary,
        ],
        { stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const worker = child;
      let output = '',
        errors = '';
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Publisher timeout: ${errors}`)), 15000);
        worker.stdout?.on('data', (chunk) => {
          output += chunk;
          if (output.includes('publication-boundary')) {
            clearTimeout(timeout);
            resolve();
          }
        });
        worker.stderr?.on('data', (chunk) => {
          errors += chunk;
        });
        worker.on('error', reject);
        worker.on('exit', (code, signal) => {
          clearTimeout(timeout);
          if (!output.includes('publication-boundary'))
            reject(new Error(`Publisher ${code}/${signal}: ${errors}`));
        });
      });
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      assert.equal((await exited)[1], 'SIGKILL');
      child = undefined;
      const page = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId });
      assert.ok(page.entries.every((e) => e.pointsPerPax === (boundary === 'before' ? 2 : 4)));
      assert.equal(page.pending, boundary === 'before');
      if (boundary === 'before') {
        // A dead client's transaction remains until server session expiry. Expire ONLY that
        // isolated worker session explicitly so the test does not wait the server's 60s interval.
        const sessionLine = output
          .split('\n')
          .find((line) => line.startsWith('publication-boundary:'));
        assert.ok(sessionLine);
        const sessionId = BSON.EJSON.parse(sessionLine.slice('publication-boundary:'.length));
        await s.db.admin().command({ killSessions: [sessionId] });
        let active = true;
        for (let attempt = 0; attempt < 50 && active; attempt++) {
          const operations = await s.db
            .admin()
            .command({ currentOp: 1, idleSessions: true, 'lsid.id': sessionId.id });
          active = operations.inprog.some(
            (operation: { transaction?: unknown }) => !!operation.transaction,
          );
          if (active) await delay(100);
        }
        assert.equal(
          active,
          false,
          'The killed worker transaction must finish server cleanup before retry',
        );
      }
      const resumed = await Promise.allSettled([
        publisher(s).publishNext(s.context, op._id),
        publisher(s).publishNext(s.context, op._id),
      ]);
      assert.ok(
        resumed.some(
          (result) => result.status === 'fulfilled' && result.value.status === 'completed',
        ),
      );
      for (const result of resumed)
        if (result.status === 'rejected') assert.match(String(result.reason), /RETRY_EXHAUSTED/);
      assert.equal((await publisher(s).publishNext(s.context, op._id)).status, 'completed');
      assert.equal((await s.recalculations().get(s.context, op._id)).status, 'completed');
      assert.equal(await s.db.collection('scoringPublications').countDocuments({}), 1);
      assert.equal(await s.db.collection('scoreSummaryRefreshes').countDocuments({}), 2);
      assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
    } finally {
      child?.kill('SIGKILL');
      await s.harness.close();
    }
  });

test('empty and entirely locked catalogs complete without touching locked season state', async () => {
  const s = await recalculationDatabase(0);
  try {
    let op = await staged(s);
    assert.equal((await publisher(s).publishNext(s.context, op._id)).status, 'completed');
    const season = (await s.seasons.listSeasons(s.context))[0];
    await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      true,
      season.version,
      'lock-empty',
      'Final',
    );
    const before = await s.db.collection('seasons').findOne({ seasonId: s.seasonId });
    const preview = await s.previews.propose(s.context, [{ minF: -40, maxF: 120, points: 1 }], 2);
    await s.previews.review(s.context, preview._id);
    op = await s.recalculations().start(s.context, preview._id, 'No open seasons', 'empty');
    assert.equal(op.seasons.length, 0);
    assert.equal(op.status, 'staged');
    assert.equal((await publisher(s).publishNext(s.context, op._id)).status, 'completed');
    assert.deepEqual(await s.db.collection('seasons').findOne({ seasonId: s.seasonId }), before);
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringPolicyId,
      preview.policy._id,
    );
  } finally {
    await s.harness.close();
  }
});

test('pagination receipts expire and authorization retries are bounded before the first database fence', async () => {
  const s = await recalculationDatabase(1);
  try {
    const page = await s.entries.readPublishedPage(s.context, { seasonId: s.seasonId });
    s.advance();
    await assert.rejects(s.entries.assertCurrentRead(s.context, page.readId), /REFRESH_REQUIRED/);
    await assert.rejects(
      s.entries.readPublishedPage(s.context, { seasonId: s.seasonId, limit: 0 }),
    );
    const { MongoServerError } = await import('mongodb');
    let attempts = 0;
    await assert.rejects(
      s.contexts.withAdminCommit(
        s.context,
        async () => {
          attempts++;
          throw new MongoServerError({
            errmsg: 'Injected genuine transient transaction failure',
            code: 112,
            errorLabels: ['TransientTransactionError'],
          });
        },
        { maxAttempts: 2, deadline: Date.now() + 10000 },
      ),
      /ADMIN_TRANSACTION_RETRY_EXHAUSTED/,
    );
    assert.equal(attempts, 2);
    await assert.rejects(
      s.contexts.withAdminCommit(
        s.context,
        async () => {
          throw new Error('Callback should never run');
        },
        { maxAttempts: 2, deadline: Date.now() - 1 },
      ),
      /ADMIN_TRANSACTION_RETRY_EXHAUSTED/,
    );
  } finally {
    await s.harness.close();
  }
});

test('season lock and unlock durably refresh every retained summary in bounded idempotent batches', async () => {
  const s = await recalculationDatabase(3);
  try {
    const scope = { teamId: s.context.teamId, regionId: s.context.regionId };
    const before = await s.db.collection('entries').find(scope).sort({ entryId: 1 }).toArray();
    const season = await s.db.collection('seasons').findOne({ ...scope, seasonId: s.seasonId });
    assert.ok(season);
    const locked = await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      true,
      season.version,
      'summary-lock',
      'Close summaries',
    );
    await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      true,
      season.version,
      'summary-lock',
      'Close summaries',
    );
    assert.equal(await s.db.collection('scoreSummaryRefreshes').countDocuments(scope), 1);
    const refresh = await s.entries.nextPublicationRefresh();
    assert.ok(refresh);
    assert.equal(refresh.phase, 'season-state');
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await assert.rejects(s.entries.queuePublicationRefresh(foreign, refresh), /NOT_FOUND/);
    assert.equal(await s.entries.queuePublicationRefresh(s.context, refresh, 1), 1);
    await Promise.all([
      s.entries.queuePublicationRefresh(s.context, refresh, 1),
      s.entries.queuePublicationRefresh(s.context, refresh, 1),
    ]);
    assert.equal(await s.entries.queuePublicationRefresh(s.context, refresh, 1), 0);
    assert.equal(await s.entries.nextPublicationRefresh(), null);
    assert.equal(
      await s.db
        .collection('messageOutbox')
        .countDocuments({ ...scope, operationKey: { $regex: '^season:' } }),
      3,
    );
    await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      false,
      locked.version,
      'summary-unlock',
      'Reopen summaries',
    );
    const reopened = await s.entries.nextPublicationRefresh();
    assert.ok(reopened);
    await s.entries.queuePublicationRefresh(s.context, reopened);
    const jobs = await s.db
      .collection('messageOutbox')
      .find({ ...scope, operationKey: { $regex: '^season:' } })
      .toArray();
    assert.equal(jobs.length, 6);
    assert.ok(jobs.every((j) => j.desiredRevision === 1 && j.desiredGenerationId === undefined));
    assert.deepEqual(
      await s.db.collection('entries').find(scope).sort({ entryId: 1 }).toArray(),
      before,
    );
    assert.equal(await s.db.collection('entryRevisions').countDocuments(scope), 3);
  } finally {
    await s.harness.close();
  }
});
