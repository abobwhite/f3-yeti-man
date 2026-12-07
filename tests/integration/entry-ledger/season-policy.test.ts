import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import { migrateSeasonPolicy } from '../../../src/modules/entry-ledger/season-policy-migration.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

test('season proposal publishes independently; migration is idempotent and preserves locked history and entry facts', async () => {
  const s = await recalculationDatabase(2);
  try {
    const second = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'second',
        label: 'Second',
        startDate: '2027-01-01',
        endDate: '2027-01-31',
        timezone: 'UTC',
      },
      undefined,
      'second',
      'Setup',
    );
    const third = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'third',
        label: 'Third',
        startDate: '2027-02-01',
        endDate: '2027-02-28',
        timezone: 'UTC',
      },
      undefined,
      'third',
      'Setup',
    );
    await s.seasons.setSeasonLock(
      s.context,
      third.seasonId,
      true,
      third.version,
      'lock-third',
      'Retain history',
    );
    const beforeEntries = await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray();
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    await s.contexts.withAdminCommit(s.context, async (session) => {
      const season = await s.seasons.repository.get(
        s.context.teamId,
        s.context.regionId,
        s.seasonId,
        session,
      );
      assert.ok(season);
      const first = await migrateSeasonPolicy(
        s.db,
        s.context,
        season,
        config,
        session,
        s.configuration.readScoringPolicy,
      );
      const again = await migrateSeasonPolicy(
        s.db,
        s.context,
        first,
        config,
        session,
        s.configuration.readScoringPolicy,
      );
      assert.deepEqual(again, first);
    });
    const beforeOthers = await s.db
      .collection('seasons')
      .find({ seasonId: { $in: [second.seasonId, third.seasonId] } })
      .toArray();
    const preview = await s.previews.propose(
      s.context,
      [{ minF: -40, maxF: 120, points: 17 }],
      config.revision,
      'scoped',
      s.seasonId,
    );
    assert.equal(preview.seasons.length, 1);
    assert.equal(preview.seasonId, s.seasonId);
    await s.previews.review(s.context, preview._id);
    let op = await s
      .recalculations()
      .start(s.context, preview._id, 'Only first season', 'apply-scoped');
    while (op.status === 'staging') op = await s.recalculations().stageNext(s.context, op._id, 1);
    const publication = createGenerationPublication({
      db: s.db,
      contexts: s.contexts,
      configuration: s.configuration,
    });
    op = await publication.publishNext(s.context, op._id);
    assert.equal(op.status, 'completed');
    assert.deepEqual(await s.configuration.rawConfiguration(s.context), config);
    assert.deepEqual(
      await s.db.collection('entries').find({}).sort({ entryId: 1 }).toArray(),
      beforeEntries,
    );
    assert.deepEqual(
      await s.db
        .collection('seasons')
        .find({ seasonId: { $in: [second.seasonId, third.seasonId] } })
        .toArray(),
      beforeOthers,
    );
    const receipt = await s.entries.saveEntry(
      s.context,
      { ...s.input, reference: { ...s.input.reference, localStartTime: '06:45' } },
      0,
      config.revision,
      'new-scoped',
    );
    const saved = await s.entries.getEntry(s.context, receipt.entryId);
    assert.equal(saved?.pointsPerPax, 17);
  } finally {
    await s.harness.close();
  }
});
