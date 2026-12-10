import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserState } from '../../../src/modules/entry-capture/browser-state.ts';
import { createAdminEntries } from '../../../src/modules/entry-ledger/admin-entries.ts';
import { entrySchema } from '../../../src/modules/entry-ledger/entry-repository.ts';
import { createLedgerReportReads } from '../../../src/modules/entry-ledger/report-reads.ts';
import { regionLocalDate, selectReportSeason } from '../../../src/shared/season-selector.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('admin lifecycle is audited, reversible, idempotent and preserves report/duplicate/lock fences', async () => {
  const f = await manualDatabase();
  try {
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => f.now,
    });
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, offset: undefined, timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Create',
      },
      0,
      1,
      'save',
    );
    const command = {
      entryId: saved.entryId,
      expectedVersion: 1,
      action: 'archive',
      reason: 'Duplicate source',
      operationKey: 'archive',
    };
    await assert.rejects(() => admin.transition(f.other, command), /FORBIDDEN/);
    await assert.rejects(() => admin.transition(f.context, { ...command, reason: ' ' }));
    await admin.transition(f.context, command);
    assert.equal((await f.entries.getEntry(f.context, saved.entryId)).status, 'archived');
    assert.equal((await admin.transition(f.context, command)).version, 2);
    assert.equal(
      await f.db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      2,
    );
    const reports = createLedgerReportReads({
      db: f.db,
      client: f.client,
      authorize: f.contexts.assertActive,
      readConfigured: f.configuration.readConfigured,
      now: () => f.now,
    });
    const read = () =>
      reports.read(f.context, (seasons, tz, date) =>
        selectReportSeason(seasons, regionLocalDate(date, tz)),
      );
    assert.equal((await read()).entryCount, 0);
    await assert.rejects(
      () =>
        f.entries.saveEntry(
          f.context,
          {
            entryId: saved.entryId,
            reference: { ...f.values, offset: undefined, timezone: 'UTC' },
            temperatureF: 20,
            reason: 'Stale',
          },
          1,
          1,
          'stale',
        ),
      /ENTRY_ARCHIVED/,
    );
    const duplicate = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, offset: undefined, timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Replay',
      },
      0,
      1,
      'duplicate',
    );
    assert.equal(duplicate.entryId, saved.entryId);
    assert.equal(duplicate.outcome, 'duplicate');
    await assert.rejects(
      () =>
        admin.transition(f.context, {
          ...command,
          action: 'restore',
          operationKey: 'wrong',
          expectedVersion: 1,
        }),
      /VERSION_CONFLICT/,
    );
    await admin.transition(f.context, {
      ...command,
      action: 'restore',
      operationKey: 'restore',
      expectedVersion: 2,
    });
    assert.equal((await read()).rows[0].points, 2);
    assert.equal(
      await f.db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      3,
    );
    await f.db
      .collection('seasons')
      .updateOne({ seasonId: f.seasonId }, { $set: { locked: true } });
    await assert.rejects(
      () => admin.transition(f.context, { ...command, expectedVersion: 3, operationKey: 'locked' }),
      /SEASON_LOCKED/,
    );
    assert.equal((await admin.detail(f.context, saved.entryId)).season.locked, true);
  } finally {
    await f.harness.close();
  }
});

test('complete browser scopes and stable equal-time capacity cursors reject foreign actors, query changes and invalid IDs', async () => {
  const f = await manualDatabase();
  try {
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => f.now,
    });
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, offset: undefined, timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Create',
      },
      0,
      1,
      'save',
    );
    const original = await f.entries.getEntry(f.context, saved.entryId);
    // Distinct natural references with equal actual start instants exercise the tie boundary.
    await f.db.collection('entries').insertMany(
      Array.from({ length: 95 }, (_, i) => {
        const id = crypto.randomUUID();
        return {
          ...original,
          _id: id,
          entryId: id,
          workoutReference: {
            ...original.workoutReference,
            aoId: i % 2 ? f.otherAoId : f.aoId,
            localStartTime: `${String(6 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
          },
          paxUserIds: i % 2 ? ['UINACTIVE'] : ['UPAX'],
          status: i % 3 ? 'active' : 'archived',
        };
      }),
    );
    const all = { season: 'all', status: 'all', sort: 'oldest' };
    const page = await admin.list(f.context, all);
    assert.equal(page.rows.length, 92);
    assert.equal(page.total, 96);
    const last = await admin.list(f.context, all, page.nextCursor);
    assert.equal(last.rows.length, 4);
    const ids = [...page.rows, ...last.rows].map((x) => x.entry.entryId);
    assert.equal(new Set(ids).size, 96);
    assert.deepEqual(ids, [...ids].sort());
    const descending = await admin.list(f.context, { ...all, sort: 'newest' });
    assert.deepEqual(
      descending.rows.map((x) => x.entry.entryId),
      [...ids].reverse().slice(0, 92),
    );
    await assert.rejects(() => admin.list(f.other, all, page.nextCursor), /FORBIDDEN/);
    await assert.rejects(
      () => admin.list(f.context, { ...all, sort: 'newest' }, page.nextCursor),
      /BROWSER_EXPIRED/,
    );
    await assert.rejects(
      () => admin.list(f.context, { ...all, aoId: crypto.randomUUID() }),
      /FILTER_INVALID/,
    );
    await assert.rejects(
      () => admin.list(f.context, { ...all, paxUserId: 'UFOREIGN' }),
      /FILTER_INVALID/,
    );
    const combined = await admin.list(f.context, {
      ...all,
      aoId: f.otherAoId,
      paxUserId: 'UINACTIVE',
    });
    assert.ok(combined.rows.length);
    assert.ok(
      combined.rows.every(
        (x) =>
          x.entry.workoutReference.aoId === f.otherAoId && x.entry.paxUserIds.includes('UINACTIVE'),
      ),
    );
    const active = await admin.list(f.context, {});
    assert.ok(active.rows.every((x) => x.entry.status === 'active'));
    assert.equal(active.query.season, f.seasonId);
    const options = await admin.identities(f.context);
    assert.ok(options.pax.includes('UINACTIVE'));
    const plan = await f.db
      .collection('entries')
      .find({
        teamId: f.context.teamId,
        regionId: f.context.regionId,
        seasonId: f.seasonId,
        status: 'active',
      })
      .sort({ 'workoutReference.startAtUtc': 1, entryId: 1 })
      .explain('executionStats');
    assert.ok(JSON.stringify(plan).includes('IXSCAN'));
    const removed = ids.filter((id) => id !== original.entryId).slice(0, 3);
    await f.db.collection('entries').deleteMany({
      teamId: f.context.teamId,
      regionId: f.context.regionId,
      entryId: { $in: removed },
    });
    const unified = await admin.list(f.context, all);
    assert.equal(unified.total, 93);
    assert.equal(unified.rows.length, 93);
    assert.equal(unified.nextCursor, undefined);
    const extraId = crypto.randomUUID();
    await f.db.collection('entries').insertOne({
      ...original,
      _id: extraId,
      entryId: extraId,
      workoutReference: { ...original.workoutReference, localStartTime: '08:59' },
    });
    const capacity = await admin.list(f.context, all);
    assert.equal(capacity.total, 94);
    assert.equal(capacity.rows.length, 92);
    assert.ok(capacity.nextCursor);
  } finally {
    await f.harness.close();
  }
});

test('archive serializes with edit/lock, rolls back effects on failure, and checks roles after browser open', async () => {
  const f = await manualDatabase();
  try {
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => f.now,
    });
    const input = {
      reference: { ...f.values, offset: undefined, timezone: 'UTC' },
      temperatureF: 20,
      reason: 'Create',
    };
    const saved = await f.entries.saveEntry(f.context, input, 0, 1, 'save');
    const command = {
      entryId: saved.entryId,
      expectedVersion: 1,
      action: 'archive',
      reason: 'Mistake',
      operationKey: 'archive',
    };
    const race = await Promise.allSettled([
      admin.transition(f.context, command),
      f.entries.saveEntry(f.context, { ...input, entryId: saved.entryId }, 1, 1, 'edit'),
    ]);
    assert.equal(race.filter((x) => x.status === 'fulfilled').length, 1);
    const current = await f.entries.getEntry(f.context, saved.entryId);
    assert.equal(current.version, 2);
    if (current.status === 'archived')
      await admin.transition(f.context, {
        ...command,
        action: 'restore',
        expectedVersion: 2,
        operationKey: 'restore',
      });
    const before = await f.entries.getEntry(f.context, saved.entryId);
    // Force an outbox uniqueness failure after the entry replacement; the entire transaction must roll back.
    await f.db.collection('messageOutbox').insertOne({
      teamId: f.context.teamId,
      regionId: f.context.regionId,
      operationKey: 'rollback',
    });
    await assert.rejects(() =>
      admin.transition(f.context, {
        ...command,
        expectedVersion: before.version,
        operationKey: 'rollback',
      }),
    );
    assert.deepEqual(await f.entries.getEntry(f.context, saved.entryId), before);
    assert.equal(
      await f.db
        .collection('entryRevisions')
        .countDocuments({ entryId: saved.entryId, version: before.version + 1 }),
      0,
    );
    const opened = await f.capture.modify(f.context, saved.entryId, 'admin-browser', f.slack);
    await f.db
      .collection('regions')
      .updateOne({ teamId: 'TONE' }, { $set: { adminUserIds: ['UOTHER'] } });
    await assert.rejects(
      () =>
        f.capture.change(
          f.context,
          opened.draft._id,
          opened.draft.version,
          f.state(opened.draft.values),
          'temperature',
        ),
      /FORBIDDEN/,
    );
    await assert.rejects(
      () =>
        f.entries.saveEntry(
          f.context,
          { ...input, adminBrowser: true, entryId: saved.entryId },
          before.version,
          1,
          'revoked',
        ),
      /FORBIDDEN/,
    );
    await assert.rejects(() => admin.list(f.context, {}), /FORBIDDEN/);
    await f.db
      .collection('regions')
      .updateOne({ teamId: 'TONE' }, { $set: { adminUserIds: ['UADMIN'] } });
    await f.db
      .collection('seasons')
      .updateOne(
        { seasonId: f.seasonId },
        { $set: { pendingScoringOperationId: crypto.randomUUID() } },
      );
    await assert.rejects(
      () =>
        admin.transition(f.context, {
          ...command,
          expectedVersion: before.version,
          operationKey: 'pending',
        }),
      /SCORING_UPDATE/,
    );
    await f.db
      .collection('seasons')
      .updateOne(
        { seasonId: f.seasonId },
        { $unset: { pendingScoringOperationId: '' }, $set: { locked: true } },
      );
    await assert.rejects(
      () =>
        admin.queue(
          f.context,
          { ...command, expectedVersion: before.version, operationKey: 'locked-queue' },
          f.operations.enqueue,
        ),
      /SEASON_LOCKED/,
    );
  } finally {
    await f.harness.close();
  }
});

test('archiving reverses the 40-point completion boundary without removing a day with another qualifying workout', async () => {
  const f = await manualDatabase();
  try {
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => f.now,
    });
    const reports = createLedgerReportReads({
      db: f.db,
      client: f.client,
      authorize: f.contexts.assertActive,
      readConfigured: f.configuration.readConfigured,
      now: () => f.now,
    });
    const read = () =>
      reports.read(f.context, (seasons, tz, date) =>
        selectReportSeason(seasons, regionLocalDate(date, tz)),
      );
    const saved = [];
    for (let i = 0; i < 20; i++)
      saved.push(
        await f.entries.saveEntry(
          f.context,
          {
            reference: {
              ...f.values,
              offset: undefined,
              timezone: 'UTC',
              localStartTime: `05:${String(i).padStart(2, '0')}`,
            },
            temperatureF: 20,
            reason: 'Same-day fixture',
          },
          0,
          1,
          `save-${i}`,
        ),
      );
    const complete = await read();
    assert.equal(complete.rows[0].points, 40);
    assert.equal(complete.rows[0].qualifyingDays, 1);
    assert.equal(complete.rows[0].attendanceCount, 20);
    const command = {
      entryId: saved[0].entryId,
      expectedVersion: 1,
      action: 'archive',
      reason: 'Mistake',
      operationKey: 'archive',
    };
    await admin.transition(f.context, command);
    const archived = await read();
    assert.equal(archived.rows[0].points, 38);
    assert.equal(archived.rows[0].qualifyingDays, 1);
    assert.equal(archived.rows[0].attendanceCount, 19);
    assert.equal(archived.facts.length, 19);
    await assert.rejects(
      () => reports.assertCurrent(f.context, complete.readId),
      /READ_REFRESH_REQUIRED/,
    );
    await admin.transition(f.context, {
      ...command,
      action: 'restore',
      expectedVersion: 2,
      operationKey: 'restore',
    });
    assert.deepEqual((await read()).rows, complete.rows);
  } finally {
    await f.harness.close();
  }
});

test('past/all seasons, independent admins, foreign tenants, inactive filters and expired cursors remain isolated', async () => {
  const f = await manualDatabase();
  try {
    let clock = f.now;
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => clock,
    });
    const past = await f.seasons.configureSeason(
      f.context,
      {
        selector: 'past',
        label: 'Past',
        timezone: 'UTC',
        startDate: '2025-11-01',
        endDate: '2025-12-31',
      },
      undefined,
      'past',
      'Configure',
    );
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, offset: undefined, timezone: 'UTC', localDate: '2025-11-23' },
        temperatureF: 20,
        reason: 'Historical',
      },
      0,
      1,
      'past-save',
    );
    assert.equal((await admin.list(f.context, {})).total, 0);
    const selected = await admin.list(f.context, {
      season: past.seasonId,
      aoId: f.aoId,
      paxUserId: 'UPAX',
    });
    assert.equal(selected.rows[0].entry.entryId, saved.entryId);
    const record = await f.db.collection('entries').findOne({ entryId: saved.entryId });
    assert.ok(record);
    await f.db.collection('entries').insertMany(
      Array.from({ length: 94 }, (_, i) => {
        const id = crypto.randomUUID();
        return {
          ...record,
          _id: id,
          entryId: id,
          workoutReference: {
            ...record.workoutReference,
            localStartTime: `${String(6 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
          },
        };
      }),
    );
    const all = { season: 'all', status: 'all', sort: 'oldest' };
    const list = await admin.list(f.context, all);
    assert.ok(list.nextCursor);
    await f.db
      .collection('regions')
      .updateOne({ teamId: 'TONE' }, { $addToSet: { adminUserIds: 'UOTHER' } });
    await assert.rejects(() => admin.list(f.other, all, list.nextCursor), /BROWSER_EXPIRED/);
    await assert.rejects(
      () => admin.list(f.context, { ...all, season: crypto.randomUUID() }),
      /SEASON_NOT_FOUND/,
    );
    f.directory.set({
      ...f.config,
      aos: f.config.aos.map((a) => ({ ...a, active: a.aoId !== f.aoId })),
    });
    await f.db
      .collection('regionConfigurations')
      .updateOne({ teamId: 'TONE' }, { $set: { 'aos.0.active': false } });
    assert.equal(
      (await admin.list(f.context, { ...all, aoId: f.aoId, paxUserId: 'UPAX' })).total,
      95,
    );
    await f.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await f.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const config = await f.db.collection('regionConfigurations').findOne({ teamId: 'TONE' });
    assert.ok(config);
    await f.db
      .collection('regionConfigurations')
      .insertOne({ ...config, _id: 'TTWO', teamId: 'TTWO', regionId: foreign.regionId });
    const season = await f.db.collection('seasons').findOne({ seasonId: f.seasonId });
    assert.ok(season);
    const id = crypto.randomUUID();
    await f.db
      .collection('seasons')
      .insertOne({ ...season, _id: id, seasonId: id, teamId: 'TTWO', regionId: foreign.regionId });
    await assert.rejects(() => admin.list(foreign, all, list.nextCursor), /BROWSER_EXPIRED/);
    await assert.rejects(() => admin.detail(foreign, saved.entryId), /FORBIDDEN/);
    assert.equal((await admin.list(foreign, all)).total, 0);
    clock = new Date(clock.getTime() + 31 * 60_000);
    await assert.rejects(() => admin.list(f.context, all, list.nextCursor), /BROWSER_EXPIRED/);
    clock = new Date('2020-01-01T00:00Z');
    assert.equal((await admin.list(f.context, {})).selectionRequired, true);
    const remoteId = crypto.randomUUID(),
      remoteEntryId = crypto.randomUUID();
    const remote = entrySchema.parse({
      ...record,
      _id: remoteEntryId,
      entryId: remoteEntryId,
      workoutReference: { ...record.workoutReference, aoId: remoteId },
      temperatureSnapshot: {
        origin: 'f3-nation',
        temperatureF: 20,
        scoringTemperatureF: 20,
        roundingRule: 'nearest-integer-half-away-from-zero-v1',
        eventInstanceId: 99,
        regionId: 11,
        aoId: 100,
        weatherSource: 'open-meteo',
        fetchedAt: f.now,
      },
      nationReference: {
        eventInstanceId: 99,
        regionId: 11,
        aoId: 100,
        aoName: 'Retained downrange AO',
        localDate: '2025-11-23',
        localStartTime: '05:30',
        timezone: 'UTC',
        source: { channelId: 'CAO', messageTs: '123.0001' },
        identities: [{ f3UserId: 1, userId: 'UPAX', isQ: false }],
      },
    });
    await f.db.collection('entries').insertOne(remote);
    assert.equal(
      (await admin.identities(f.context)).aos.find((a) => a.value === remoteId)?.label,
      'Retained downrange AO',
    );
    assert.equal(
      (await admin.list(f.context, { season: past.seasonId, aoId: remoteId })).rows[0].entry
        .entryId,
      remoteEntryId,
    );
    let stateClock = new Date();
    const states = createBrowserState(f.db, () => stateClock);
    const mine = await states.save(f.context, all, list.nextCursor);
    const theirs = await states.save(f.other, { ...all, status: 'archived' });
    assert.equal((await states.latest(f.context))?._id, mine._id);
    assert.equal((await states.latest(f.other))?._id, theirs._id);
    await assert.rejects(() => states.get(f.other, mine._id), /BROWSER_EXPIRED/);
    assert.equal((await states.get(f.context, mine._id)).cursor, list.nextCursor);
    stateClock = new Date(stateClock.getTime() + 31 * 60_000);
    await assert.rejects(() => states.get(f.context, mine._id), /BROWSER_EXPIRED/);
  } finally {
    await f.harness.close();
  }
});

test('archive, restore and explicit season locking serialize without lost transitions or duplicate audit', async () => {
  const f = await manualDatabase();
  try {
    const admin = createAdminEntries({
      db: f.db,
      client: f.client,
      contexts: f.contexts,
      readConfigured: f.configuration.readConfigured,
      authorizeMember: async () => {},
      now: () => f.now,
    });
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, offset: undefined, timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Race fixture',
      },
      0,
      1,
      'save',
    );
    const base = { entryId: saved.entryId, expectedVersion: 1, reason: 'Race confirmation' };
    const first = await Promise.allSettled([
      admin.transition(f.context, { ...base, action: 'archive', operationKey: 'archive-race' }),
      admin.transition(f.context, {
        ...base,
        action: 'restore',
        operationKey: 'noop-restore-race',
      }),
    ]);
    assert.equal(first[0].status, 'fulfilled');
    let entry = await f.entries.getEntry(f.context, saved.entryId);
    assert.equal(entry.status, 'archived');
    assert.equal(entry.version, 2);
    assert.equal(
      await f.db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      2,
    );
    const second = await Promise.allSettled([
      admin.transition(f.context, {
        ...base,
        expectedVersion: 2,
        action: 'restore',
        operationKey: 'restore-race',
      }),
      admin.transition(f.context, {
        ...base,
        expectedVersion: 2,
        action: 'archive',
        operationKey: 'noop-archive-race',
      }),
    ]);
    assert.equal(second[0].status, 'fulfilled');
    entry = await f.entries.getEntry(f.context, saved.entryId);
    assert.equal(entry.status, 'active');
    assert.equal(entry.version, 3);
    assert.equal(
      await f.db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      3,
    );
    const preview = await f.seasons.previewSeasonLock(f.context, f.seasonId, true);
    const lockRace = await Promise.allSettled([
      admin.transition(f.context, {
        ...base,
        expectedVersion: 3,
        action: 'archive',
        operationKey: 'lock-race',
      }),
      f.seasons.confirmSeasonLock(f.context, preview.previewId, 'Close season'),
    ]);
    assert.equal(lockRace.filter((x) => x.status === 'fulfilled').length, 1);
    let season = (await f.seasons.listSeasons(f.context))[0];
    if (!season.locked) {
      const fresh = await f.seasons.previewSeasonLock(f.context, f.seasonId, true);
      await f.seasons.confirmSeasonLock(f.context, fresh.previewId, 'Close after archive');
    }
    season = (await f.seasons.listSeasons(f.context))[0];
    assert.equal(season.locked, true);
    const before = await f.entries.getEntry(f.context, saved.entryId);
    await assert.rejects(
      () =>
        admin.transition(f.context, {
          ...base,
          expectedVersion: before.version,
          action: before.status === 'archived' ? 'restore' : 'archive',
          operationKey: 'after-lock',
        }),
      /SEASON_LOCKED/,
    );
    assert.deepEqual(await f.entries.getEntry(f.context, saved.entryId), before);
    assert.equal(
      await f.db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      before.version,
    );
  } finally {
    await f.harness.close();
  }
});
