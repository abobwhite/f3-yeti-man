import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultScoringBands,
  hasEarnedPatch,
  sumPoints,
} from '../../../src/modules/entry-ledger/scoring.ts';
import { createSummaryOutbox } from '../../../src/modules/entry-ledger/summary-outbox.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('C1 persists every scoring boundary, duplicate-safe attendance and 39/40/41-point corrections through real setup/ledger', async () => {
  const s = await manualDatabase(false);
  try {
    await assert.rejects(
      s.entries.saveEntry(
        s.context,
        {
          reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
          temperatureF: 20,
          reason: 'Before setup',
        },
        0,
        1,
        'before-setup',
      ),
      /SETUP_REQUIRED/,
    );
    await s.configuration.confirmInitialSetup(
      s.context,
      { ...s.config, scoringBands: [...defaultScoringBands] },
      s.slack,
    );
    await s.seasons.configureSeason(
      s.context,
      {
        selector: 'c1',
        label: 'C1',
        timezone: 'UTC',
        startDate: '2026-11-01',
        endDate: '2026-12-31',
      },
      undefined,
      'c1-season',
      'Admin-confirmed setup',
    );
    const saved: { entryId: string; pointsPerPax: number }[] = [];
    const input = (index: number, temperature: number | string) => ({
      reference: {
        aoId: s.aoId,
        localDate: '2026-11-22',
        localStartTime: `01:${String(index).padStart(2, '0')}`,
        timezone: 'UTC',
        paxUserIds: ['UPAX', 'UPAX'],
      },
      temperatureF: temperature,
      reason: 'Synthetic checkpoint',
    });
    const boundaries = [
      [-40, 5],
      [0, 5],
      [1, 4],
      [10, 4],
      [11, 3],
      [18, 3],
      [19, 2],
      [25, 2],
      [26, 1],
      [32, 1],
      [33, 0],
      [120, 0],
    ];
    for (const [index, [temperature, points]] of boundaries.entries()) {
      const receipt = await s.entries.saveEntry(
        s.context,
        input(index, temperature),
        0,
        1,
        `boundary-${index}`,
      );
      const entry = await s.entries.getEntry(s.context, receipt.entryId);
      assert.equal(entry.pointsPerPax, points);
      assert.deepEqual(entry.paxUserIds, ['UPAX']);
      saved.push(entry);
      assert.equal(
        (await s.entries.saveEntry(s.context, input(index, temperature), 0, 1, `boundary-${index}`))
          .entryId,
        entry.entryId,
      );
    }
    assert.equal(sumPoints(saved.map((entry) => entry.pointsPerPax)), 30);
    for (const [index, temperature, total] of [
      [12, 10, 34],
      [13, 0, 39],
      [14, 32, 40],
      [15, 32, 41],
    ]) {
      const receipt = await s.entries.saveEntry(
        s.context,
        input(index, temperature),
        0,
        1,
        `patch-${index}`,
      );
      saved.push(await s.entries.getEntry(s.context, receipt.entryId));
      assert.equal(sumPoints(saved.map((entry) => entry.pointsPerPax)), total);
      assert.equal(hasEarnedPatch(total), total >= 40);
    }
    for (const index of [15, 14]) {
      await s.entries.saveEntry(
        s.context,
        { ...input(index, 33), entryId: saved[index].entryId },
        1,
        1,
        `correct-${index}`,
      );
      saved[index] = await s.entries.getEntry(s.context, saved[index].entryId);
    }
    const corrected = sumPoints(saved.map((entry) => entry.pointsPerPax));
    assert.equal(corrected, 39);
    assert.equal(hasEarnedPatch(corrected), false);
    for (const [index, temperature] of [-41, 121, '20.5', ''].entries())
      await assert.rejects(
        s.entries.saveEntry(s.context, input(20 + index, temperature), 0, 1, `invalid-${index}`),
      );
    assert.equal(await s.db.collection('entries').countDocuments({}), 16);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 18);
    assert.equal(await s.db.collection('operationReceipts').countDocuments({}), 18);
    assert.equal(await s.db.collection('messageOutbox').countDocuments({}), 18);
    // Simulate metadata renaming after genuine setup; AO management is a later feature.
    await s.db
      .collection('regionConfigurations')
      .updateOne({ teamId: s.context.teamId }, { $set: { 'aos.0.name': 'Renamed AO' } });
    const originalInfo = s.slack.users.info;
    s.slack.users.info = async (args) => {
      const response = await originalInfo(args);
      return { ...response, user: { ...response.user, real_name: 'Renamed PAX' } };
    };
    const retained = await s.entries.getEntry(s.context, saved[0].entryId);
    assert.equal(retained.workoutReference.aoId, s.aoId);
    assert.deepEqual(retained.paxUserIds, ['UPAX']);
    assert.equal(
      (await s.entries.getSummaryState(s.context, retained.entryId)).aoName,
      'Renamed AO',
    );
  } finally {
    await s.harness.close();
  }
});

test('C1 rejects malformed stored facts/receipts/outbox results, and tenant predicates hide even corrupted foreign documents', async () => {
  const s = await manualDatabase();
  try {
    const receipt = await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Synthetic boundary',
      },
      0,
      1,
      'valid',
    );
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UTWO',
      active: true,
      botToken: {},
    });
    const other = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UTWO',
      appId: 'AAPP',
    });
    const originalInfo = s.slack.users.info;
    s.slack.users.info = async (args) =>
      args.user === 'UTWO'
        ? { ok: true, user: { id: 'UTWO', team_id: 'TTWO', deleted: false, is_bot: false } }
        : originalInfo(args);
    await s.db
      .collection('entries')
      .updateOne({ entryId: receipt.entryId }, { $set: { version: 'malformed' } });
    await assert.rejects(
      s.entries.getEntry(s.context, receipt.entryId),
      (error) => error instanceof Error && error.name === 'ZodError',
    );
    await assert.rejects(s.entries.getEntry(other, receipt.entryId), /NOT_FOUND_OR_FORBIDDEN/);
    await s.db
      .collection('operationReceipts')
      .updateOne({ operationKey: 'valid' }, { $set: { version: 'malformed' } });
    await assert.rejects(
      s.entries.getSaveReceipt(s.context, 'valid'),
      (error) => error instanceof Error && error.name === 'ZodError',
    );
    assert.equal(await s.entries.getSaveReceipt(other, 'valid'), null);
    await s.db
      .collection('messageOutbox')
      .updateOne({ operationKey: 'valid' }, { $set: { desiredRevision: 'malformed' } });
    const outbox = createSummaryOutbox(s.db);
    assert.equal(await outbox.claim(other, 'valid'), null);
    await assert.rejects(
      outbox.claim(s.context, 'valid'),
      (error) => error instanceof Error && error.name === 'ZodError',
    );
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('entryScoreGenerations').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});
