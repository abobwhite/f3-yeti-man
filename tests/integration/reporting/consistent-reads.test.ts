import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import { createLedgerReportReads } from '../../../src/modules/entry-ledger/report-reads.ts';
import { createSlackReportLabelLookup } from '../../../src/modules/reporting/labels.ts';
import {
  regionLocalDate,
  selectReportSeason,
} from '../../../src/modules/reporting/season-selector.ts';
import {
  createReportSnapshots,
  provisionReportIndexes,
} from '../../../src/modules/reporting/snapshots.ts';
import { requireMember } from '../../../src/modules/workspace-foundation/members.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

function source(s: Awaited<ReturnType<typeof manualDatabase>>, now = () => s.now) {
  return createLedgerReportReads({
    db: s.db,
    client: s.client,
    authorize: (c) => requireMember(c, c.actorUserId, s.slack, s.contexts.assertActive),
    readConfigured: s.configuration.readConfigured,
    now,
  });
}
const resolve = (seasons: Parameters<typeof selectReportSeason>[0], timezone: string, now: Date) =>
  selectReportSeason(seasons, regionLocalDate(now, timezone));

async function save(
  s: Awaited<ReturnType<typeof manualDatabase>>,
  ids: string[],
  time = '05:30',
  temperature = '20',
) {
  return s.entries.saveEntry(
    s.context,
    {
      reference: {
        aoId: s.aoId,
        localDate: '2026-11-23',
        localStartTime: time,
        timezone: 'UTC',
        paxUserIds: ids,
      },
      temperatureF: temperature,
      reason: 'Report fixture',
    },
    0,
    1,
    `report:${time}`,
  );
}

test('reports keep active attendance, same-day metrics, stable duplicate labels and ranks across opaque pages', async () => {
  const s = await manualDatabase();
  try {
    await provisionReportIndexes(s.db);
    await save(s, ['UONE', 'UTWO']);
    await save(s, ['UONE', 'UTWO'], '05:31');
    const archived = await save(s, ['UARCHIVED'], '05:32');
    await s.db
      .collection('entries')
      .updateOne({ entryId: archived.entryId }, { $set: { status: 'archived' } });
    const zero = await save(s, ['UZERO'], '05:33');
    await s.db
      .collection('entries')
      .updateOne({ entryId: zero.entryId }, { $set: { pointsPerPax: 0 } });
    // Historical inactive identities stay credited even though new attendance validation rejects them.
    await s.db
      .collection('entries')
      .updateOne({ entryId: zero.entryId }, { $addToSet: { paxUserIds: 'UINACTIVE' } });
    let renamed = false;
    let offline = false;
    const reports = createReportSnapshots({
      db: s.db,
      ledger: source(s),
      now: () => s.now,
      async lookupLabels(c, ids) {
        if (offline) throw new Error('Slack unavailable');
        return ids.map((userId) => ({
          teamId: c.teamId,
          userId,
          label: renamed ? `New ${userId}` : 'Same',
          inactive: userId === 'UINACTIVE',
        }));
      },
    });
    const first = await reports.create(s.context, { pageSize: 1 });
    assert.equal(first.context.regionName, 'Region');
    assert.equal(first.context.timezone, 'UTC');
    assert.equal(first.context.season.selector, 'test');
    assert.equal(first.context.generatedAt.toISOString(), s.now.toISOString());
    assert.equal(first.context.policies.length, 1);
    assert.equal(first.total, 4);
    assert.equal(first.entryCount, 3);
    assert.equal(first.start, 1);
    assert.equal(first.end, 1);
    assert.equal(first.shareable, true);
    assert.deepEqual(first.rows[0], {
      userId: 'UONE',
      label: 'Same',
      inactive: false,
      points: 4,
      qualifyingDays: 1,
      attendanceCount: 2,
      rank: 1,
    });
    assert.ok(first.nextCursor);
    renamed = true;
    const second = await reports.page(s.context, first.reportId, first.nextCursor);
    assert.equal(second.rows[0].userId, 'UTWO');
    assert.equal(second.rows[0].rank, 1);
    assert.equal(second.rows[0].label, 'Same');
    const refreshed = await reports.create(s.context);
    assert.equal(refreshed.rows[0].label, 'New UONE');
    assert.equal(refreshed.rows.find((row) => row.userId === 'UINACTIVE')?.inactive, true);
    assert.equal(refreshed.rows.find((row) => row.userId === 'UZERO')?.qualifyingDays, 0);
    offline = true;
    assert.equal((await reports.create(s.context)).rows[0].label, 'New UONE');
    await assert.rejects(
      reports.page(s.other, first.reportId, first.nextCursor),
      /REPORT_REFRESH_REQUIRED/,
    );
    await assert.rejects(
      reports.page(s.context, first.reportId, randomUUID()),
      /REPORT_REFRESH_REQUIRED/,
    );
    const different = await reports.create(s.context, { pageSize: 1 });
    await assert.rejects(
      reports.page(s.context, different.reportId, first.nextCursor),
      /REPORT_REFRESH_REQUIRED/,
    );
    await reports.assertCurrent(s.context, first.reportId);
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $inc: { mutationFence: 1 } });
    await assert.rejects(reports.assertCurrent(s.context, first.reportId), /READ_REFRESH_REQUIRED/);
    await assert.rejects(
      reports.page(s.context, first.reportId, first.nextCursor),
      /READ_REFRESH_REQUIRED/,
    );
    const expired = createReportSnapshots({
      db: s.db,
      ledger: source(s),
      now: () => new Date(s.now.getTime() + 16 * 60_000),
    });
    await assert.rejects(
      expired.assertCurrent(s.context, different.reportId),
      /REPORT_REFRESH_REQUIRED/,
    );
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('custom, empty, locked and upcoming seasons are read-only; invalid selectors and setup fail explicitly', async () => {
  const s = await manualDatabase();
  try {
    const reports = createReportSnapshots({ db: s.db, ledger: source(s), now: () => s.now });
    const empty = await reports.create(s.context);
    assert.equal(empty.total, 0);
    assert.equal(empty.start, 0);
    assert.equal(empty.end, 0);
    assert.equal(empty.nextCursor, undefined);
    assert.deepEqual(empty.context.policies, [
      {
        scoringPolicyId: (await s.configuration.rawConfiguration(s.context))?.scoringPolicyId,
        scoringPolicyRevision: 1,
      },
    ]);
    const future = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'custom-future',
        label: 'Future',
        startDate: '2027-02-01',
        endDate: '2027-03-01',
        timezone: 'UTC',
      },
      undefined,
      'future',
      'Future fixture',
    );
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: future.seasonId }, { $set: { locked: true } });
    const selected = await reports.create(s.context, { selector: 'custom-future' });
    assert.equal(selected.context.season.locked, true);
    assert.equal(selected.context.season.seasonId, future.seasonId);
    await assert.rejects(
      reports.create(s.context, { selector: 'unknown' }),
      /REPORT_SEASON_UNKNOWN/,
    );
    await assert.rejects(reports.create(s.context, { pageSize: 21 }));
    const upcoming = createReportSnapshots({
      db: s.db,
      ledger: source(s, () => new Date('2025-01-01T00:00:00Z')),
      now: () => new Date('2025-01-01T00:00:00Z'),
    });
    await assert.rejects(upcoming.create(s.context), /REPORT_SEASON_SELECTION_REQUIRED/);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 2);
    await s.db.collection('regionConfigurations').deleteMany({});
    await assert.rejects(reports.create(s.context), /SETUP_REQUIRED/);
  } finally {
    await s.harness.close();
  }
});

test('ledger report metrics use a single committed view even when facts and season fences change mid-read', async () => {
  const s = await manualDatabase();
  try {
    await save(s, ['UPAX']);
    const originalSeason = await s.db.collection('seasons').findOne({ seasonId: s.seasonId });
    assert.ok(originalSeason);
    let changed = false;
    const ledger = createLedgerReportReads({
      db: s.db,
      client: s.client,
      authorize: s.contexts.assertActive,
      now: () => s.now,
      async readConfigured(c, session) {
        const config = await s.configuration.readConfigured(c, session);
        if (!changed) {
          changed = true;
          const writer = s.client.startSession();
          try {
            await writer.withTransaction(async () => {
              await s.db
                .collection('entries')
                .updateOne(
                  { teamId: c.teamId },
                  { $set: { pointsPerPax: 40 } },
                  { session: writer },
                );
              await s.db
                .collection('seasons')
                .updateOne(
                  { seasonId: s.seasonId },
                  { $inc: { mutationFence: 1 } },
                  { session: writer },
                );
            });
          } finally {
            await writer.endSession();
          }
        }
        return config;
      },
    });
    const before = await ledger.read(s.context, resolve);
    assert.equal(before.rows[0].points, 2);
    assert.equal(before.context.season.mutationFence, originalSeason.mutationFence);
    await assert.rejects(ledger.assertCurrent(s.context, before.readId), /READ_REFRESH_REQUIRED/);
    assert.equal((await source(s).read(s.context, resolve)).rows[0].points, 40);
    await assert.rejects(
      ledger.read(s.context, () => ({ seasonId: randomUUID() }) as ReturnType<typeof resolve>),
      /REPORT_SEASON_UNKNOWN/,
    );
  } finally {
    await s.harness.close();
  }
});

test('pending scoring uses the last published scores, disables sharing and invalidates snapshots after publication', async () => {
  const s = await recalculationDatabase(3);
  try {
    const reports = createReportSnapshots({ db: s.db, ledger: source(s), now: () => s.now });
    const before = await reports.create(s.context);
    assert.equal(before.rows[0].points, 4);
    let op = await s
      .recalculations()
      .start(s.context, s.proposal._id, 'Scoring fixture', 'report-update');
    await assert.rejects(
      reports.assertCurrent(s.context, before.reportId),
      /READ_REFRESH_REQUIRED/,
    );
    const pending = await reports.create(s.context);
    assert.equal(pending.shareable, false);
    assert.equal(pending.context.pending, true);
    assert.equal(pending.warnings.length, 1);
    assert.equal(pending.rows[0].points, 4);
    await reports.assertCurrent(s.context, pending.reportId, false);
    await assert.rejects(
      reports.assertCurrent(s.context, pending.reportId),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    while (op.status !== 'staged') op = await s.recalculations().stageNext(s.context, op._id, 1);
    await createGenerationPublication({
      db: s.db,
      contexts: s.contexts,
      configuration: s.configuration,
      now: () => s.now,
    }).publishNext(s.context, op._id);
    await assert.rejects(
      reports.assertCurrent(s.context, pending.reportId),
      /READ_REFRESH_REQUIRED/,
    );
    const after = await reports.create(s.context);
    assert.equal(after.rows[0].points, 8);
    assert.equal(after.shareable, true);
    assert.equal(after.context.policies[0].scoringPolicyId, s.proposal.policy._id);
    const active = await s.db.collection('entries').findOne({ status: 'active' });
    assert.ok(active);
    await s.db
      .collection('entryScoreGenerations')
      .deleteOne({ entryId: active.entryId, generationId: after.context.generationId });
    await assert.rejects(reports.create(s.context), /PUBLISHED_SCORE_UNAVAILABLE/);
  } finally {
    await s.harness.close();
  }
});

test('two tenants never share season selectors, metrics, labels or opaque receipts; malformed stored results are rejected', async () => {
  const s = await manualDatabase();
  try {
    await save(s, ['UPAX']);
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const two = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    const secondDirectory = {
      ...config,
      f3NationRegionId: 11,
      regionName: 'Second region',
      aos: config.aos.map((a) => ({ ...a, f3NationAoId: (a.f3NationAoId ?? 20) + 100 })),
    };
    s.directory.set(secondDirectory);
    await s.db.collection('regionConfigurations').insertOne({
      ...secondDirectory,
      _id: 'TTWO',
      teamId: 'TTWO',
      regionId: two.regionId,
      regionName: 'Second region',
    });
    const season = await s.db.collection('seasons').findOne({ seasonId: s.seasonId });
    assert.ok(season);
    await s.db.collection('seasons').insertOne({
      ...season,
      _id: randomUUID(),
      teamId: 'TTWO',
      regionId: two.regionId,
      seasonId: randomUUID(),
    });
    const ledger = createLedgerReportReads({
      db: s.db,
      client: s.client,
      authorize: s.contexts.assertActive,
      readConfigured: s.configuration.readConfigured,
      now: () => s.now,
    });
    const reports = createReportSnapshots({
      db: s.db,
      ledger,
      now: () => s.now,
      lookupLabels: async () => [{ teamId: 'TTWO', userId: 'UPAX', label: 'Foreign' }],
    });
    const first = await reports.create(s.context);
    assert.equal(first.rows[0].label, 'UPAX');
    const second = await reports.create(two);
    assert.equal(second.context.regionName, 'Second region');
    assert.equal(second.total, 0);
    await assert.rejects(reports.assertCurrent(two, first.reportId), /REPORT_REFRESH_REQUIRED/);
    const read = await ledger.read(s.context, resolve);
    await assert.rejects(ledger.assertCurrent(two, read.readId), /READ_REFRESH_REQUIRED/);
    await assert.rejects(source(s).read(two, resolve), /eligible local workspace member/);
    await s.db
      .collection('entries')
      .updateOne({ teamId: 'TONE' }, { $set: { pointsPerPax: 'bad' } });
    await assert.rejects(reports.create(s.context));
    await s.db.collection('seasons').updateOne({ teamId: 'TONE' }, { $set: { locked: 'bad' } });
    await assert.rejects(reports.create(s.context));
  } finally {
    await s.harness.close();
  }
});

test('Slack identity lookup is bounded, local, inactive-compatible and falls back safely per user', async () => {
  const s = await manualDatabase();
  try {
    await save(s, ['UONE', 'UTWO', 'UTHREE', 'UFOUR', 'UFIVE', 'USIX']);
    let current = 0;
    let maximum = 0;
    const lookup = createSlackReportLabelLookup(async () => ({
      users: {
        async info({ user }) {
          current++;
          maximum = Math.max(maximum, current);
          await Promise.resolve();
          current--;
          if (user === 'UONE') throw new Error('unavailable');
          if (user === 'UTWO') return { ok: false };
          return {
            ok: true,
            user: {
              id: user,
              team_id: user === 'UTHREE' ? 'TTWO' : 'TONE',
              deleted: user === 'UFOUR',
              name: 'Name',
              profile: user === 'UFIVE' ? { display_name: 'Display' } : undefined,
            },
          };
        },
      },
    }));
    const reports = createReportSnapshots({
      db: s.db,
      ledger: source(s),
      lookupLabels: lookup,
      now: () => s.now,
    });
    const report = await reports.create(s.context);
    assert.equal(maximum, 5);
    const byId = new Map(report.rows.map((row) => [row.userId, row]));
    assert.equal(byId.get('UONE')?.label, 'UONE');
    assert.equal(byId.get('UTWO')?.label, 'UTWO');
    assert.equal(byId.get('UTHREE')?.label, 'UTHREE');
    assert.equal(byId.get('UFOUR')?.inactive, true);
    assert.equal(byId.get('UFIVE')?.label, 'Display');
    assert.equal(byId.get('USIX')?.label, 'Name');
    const malformed = createReportSnapshots({
      db: s.db,
      ledger: source(s),
      lookupLabels: async () => 'bad',
      now: () => s.now,
    });
    assert.equal(
      (await malformed.create(s.context)).rows.find((row) => row.userId === 'UFIVE')?.label,
      'Display',
    );
  } finally {
    await s.harness.close();
  }
});

test('bounded source batches return complete metrics and reject oversized seasons without partial snapshots', async () => {
  const s = await manualDatabase();
  try {
    await save(s, ['UPAX']);
    const template = await s.db.collection('entries').findOne({ teamId: 'TONE' });
    assert.ok(template);
    const entries = s.db.collection('entries');
    // Raw retained-history fixtures exercise bounds independently of save command latency.
    const copy = () => ({
      ...template,
      _id: randomUUID(),
      entryId: randomUUID(),
      workoutReference: { ...template.workoutReference, aoId: randomUUID() },
    });
    await entries.insertMany(Array.from({ length: 200 }, copy));
    const reports = createReportSnapshots({ db: s.db, ledger: source(s), now: () => s.now });
    const complete = await reports.create(s.context);
    assert.equal(complete.entryCount, 201);
    assert.equal(complete.rows[0].points, 402);
    assert.equal(complete.rows[0].attendanceCount, 201);
    assert.equal(complete.rows[0].qualifyingDays, 1);
    const retained = await s.db.collection('reportSnapshots').countDocuments({});
    await entries.insertMany(Array.from({ length: 9800 }, copy));
    await assert.rejects(reports.create(s.context), /REPORT_TOO_LARGE/);
    assert.equal(await s.db.collection('reportSnapshots').countDocuments({}), retained);
    const templateSeason = await s.db.collection('seasons').findOne({ seasonId: s.seasonId });
    assert.ok(templateSeason);
    const seasonRecords = s.db.collection('seasons');
    await seasonRecords.insertMany(
      Array.from({ length: 500 }, (_, i) => ({
        ...templateSeason,
        _id: randomUUID(),
        seasonId: randomUUID(),
        selector: `limit-${i}`,
      })),
    );
    await assert.rejects(reports.create(s.context), /REPORT_TOO_LARGE/);
    assert.equal(await s.db.collection('reportSnapshots').countDocuments({}), retained);
  } finally {
    await s.harness.close();
  }
});
