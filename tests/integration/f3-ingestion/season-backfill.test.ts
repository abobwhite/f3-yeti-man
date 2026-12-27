import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationEntryProvider } from '../../../src/modules/entry-ledger/nation-entries.ts';
import { createManualLinkRefresh } from '../../../src/modules/f3-ingestion/manual-link-refresh.ts';
import {
  createSeasonBackfill,
  provisionSeasonBackfillIndexes,
} from '../../../src/modules/f3-ingestion/season-backfill.ts';
import { nationEditFixture } from '../../fixtures/nation-edit.ts';

async function setup() {
  let backfill: ReturnType<typeof createSeasonBackfill>;
  const f = await nationEditFixture((...args) => backfill.authorize(...args));
  await provisionSeasonBackfillIndexes(f.db);
  let failScan = false;
  const scanDates: string[] = [];
  let notifications = 0;
  backfill = createSeasonBackfill({
    db: f.db,
    configuration: f.configuration,
    edits: f.edits,
    api: async () => ({
      async get(path, params, useKey) {
        assert.equal(path, '/v1/event-instance');
        assert.equal(useKey, true);
        assert.equal(params?.regionOrgId, '10');
        assert.equal(params?.startDate, params?.startDateTo);
        scanDates.push(String(params?.startDate));
        if (failScan) throw Error('F3_API_UNAVAILABLE');
        const rows =
          params?.startDate === f.detail.startDate
            ? [
                f.detail,
                { ...f.detail, id: 31, startTime: null },
                { ...f.detail, id: 32, orgId: 999 },
                { ...f.detail, id: 33, isPrivate: true },
              ]
            : [];
        return { eventInstances: rows, totalCount: rows.length };
      },
    }),
    resolve: f.editOptions.resolve,
    requireAdmin: f.contexts.requireAdmin,
    withAdminCommit: f.contexts.withAdminCommit,
    queueOutcome: (context, transitionId, message, session) =>
      f.operations.enqueue(
        context,
        {
          operationKey: `season-backfill-outcome:${transitionId}`,
          type: 'season-backfill-outcome',
          payloadRef: JSON.stringify({ userId: context.actorUserId, message }),
        },
        session,
      ),
    notify: async () => {
      notifications++;
    },
    now: f.now,
  });
  async function start() {
    await f.client.withSession((session) =>
      session.withTransaction(() =>
        backfill.start(
          f.context,
          {
            id: f.seasonId,
            label: 'Test',
            startDate: '2026-11-22',
            endDate: '2026-12-31',
            cutoff: f.now(),
            timezone: 'UTC',
          },
          session,
        ),
      ),
    );
  }
  async function cycle(times: number) {
    for (let i = 0; i < times; i++) {
      await backfill.runOnce();
      await f.edits.runOnce();
      f.tick(3500);
    }
  }
  return {
    ...f,
    backfill,
    start,
    cycle,
    scanDates,
    notifications: () => notifications,
    async outcomes() {
      const jobs = await f.db
        .collection('operationalJobs')
        .find({ type: 'season-backfill-outcome' })
        .toArray();
      return jobs.map((job) => JSON.parse(job.payloadRef));
    },
    failScan(value: boolean) {
      failScan = value;
    },
  };
}

test('backfill checkpoints after a scan error, collects missing temperature, and recovers one upstream write quietly', async () => {
  const f = await setup();
  try {
    assert.equal(await f.backfill.summary(f.context), undefined);
    await f.cycle(1);
    assert.deepEqual(f.scanDates, []);
    await f.start();
    await assert.rejects(f.start(), /E11000/);
    await f.cycle(1);
    f.failScan(true);
    await f.cycle(1);
    assert.equal((await f.backfill.summary(f.context))?.run.phase, 'failed');
    assert.deepEqual(
      (await f.outcomes()).map((outcome) => outcome.userId),
      ['UADMIN'],
    );
    assert.match((await f.outcomes())[0].message, /paused after an error/);
    f.failScan(false);
    await f.backfill.retry(f.context);
    await f.cycle(5);
    assert.deepEqual(f.scanDates, ['2026-11-22', '2026-11-23', '2026-11-23']);
    const page = await f.backfill.page(f.context, 'weather', 0);
    assert.equal(page.rows.length, 1);
    assert.ok(
      (await f.outcomes()).some((outcome) => outcome.message.includes('enter temperatures')),
    );
    await f.backfill.clear(f.context, page.run._id);
    assert.equal((await f.backfill.summary(f.context))?.run.clearedBy, undefined);
    assert.equal(page.rows[0]?.startTime, '05:30');
    assert.equal(page.rows[0]?.target.eventInstanceId, 30);
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await assert.rejects(f.backfill.page(f.other, 'weather', 0), /ADMIN|FORBIDDEN/i);
    await assert.rejects(
      f.backfill.saveTemperatures(
        f.context,
        page.run._id,
        new Map([
          [30, -1.5],
          [999, 30],
        ]),
      ),
      /BACKFILL_STALE_FORM/,
    );
    assert.equal((await f.backfill.summary(f.context))?.counts.weather, 1);
    await f.backfill.saveTemperatures(f.context, page.run._id, new Map([[30, -1.5]]));
    f.controls.afterWrite = async () => {
      f.controls.failReads = true;
    };
    await f.cycle(6);
    assert.equal((await f.backfill.summary(f.context))?.counts.review, 1);
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    f.controls.failReads = false;
    f.controls.afterWrite = undefined;
    await f.backfill.retry(f.context);
    await f.cycle(7);
    assert.equal((await f.backfill.summary(f.context))?.counts.saved, 1);
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
    assert.ok(f.notifications() > 0);
    const outcomes = await f.outcomes();
    assert.equal(outcomes.filter((outcome) => outcome.message.includes('is complete')).length, 1);
    await assert.rejects(f.backfill.clear(f.other, page.run._id), /ADMIN|FORBIDDEN/i);
    await f.backfill.clear(f.context, page.run._id);
    assert.deepEqual((await f.backfill.summary(f.context))?.run.clearedBy, ['UADMIN']);
    assert.equal((await f.backfill.summary(f.context))?.counts.saved, 1);
    await f.backfill.retry(f.context);
    await f.cycle(3);
    assert.equal(f.writes(), 1);
    assert.deepEqual(await f.outcomes(), outcomes);
  } finally {
    await f.harness.close();
  }
});

test('unresolved attendance goes to review and retry uses captured weather without writing', async () => {
  const f = await setup();
  try {
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 25,
      observed_at: '2026-11-23T05:30:00Z',
    };
    f.controls.attendanceComplete = false;
    await f.start();
    await f.cycle(5);
    const review = await f.backfill.page(f.context, 'review', 0);
    assert.equal(review.rows[0]?.reason, 'ACTUAL_ATTENDANCE_INCOMPLETE');
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    f.controls.attendanceComplete = true;
    await f.backfill.retry(f.context);
    await f.cycle(6);
    assert.equal((await f.backfill.summary(f.context))?.counts.saved, 1);
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
  } finally {
    await f.harness.close();
  }
});

test('an expired claim is recoverable and concurrent workers leave an archived linked entry untouched', async () => {
  const f = await setup();
  try {
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 25,
      observed_at: '2026-11-23T05:30:00Z',
    };
    const preview = await f.edits.preview(f.context, f.target);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    await f.db.collection('entries').updateOne({}, { $set: { status: 'archived' } });
    const outboxBefore = await f.db.collection('messageOutbox').countDocuments();
    await f.start();
    await f.db.collection('seasonBackfillRuns').updateOne(
      {},
      {
        $set: { lease: 'lost-worker', leaseUntil: new Date(f.now().getTime() + 1000) },
      },
    );
    await f.backfill.runOnce();
    assert.deepEqual(f.scanDates, []);
    f.tick(1500);
    await Promise.all([f.backfill.runOnce(), f.backfill.runOnce()]);
    assert.deepEqual(f.scanDates, ['2026-11-22']);
    await f.cycle(6);
    const summary = await f.backfill.summary(f.context);
    assert.equal(summary?.counts.skipped, 1);
    assert.equal(summary?.counts.saved, 0);
    assert.equal(await f.db.collection('entries').countDocuments({ status: 'archived' }), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), outboxBefore);
    assert.equal(f.writes(), 0);
  } finally {
    await f.harness.close();
  }
});

test('backfilled entries refresh upstream weather and attendance without publishing historical summaries', async () => {
  const f = await setup();
  try {
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 25,
      observed_at: '2026-11-23T05:30:00Z',
    };
    await f.start();
    await f.cycle(6);
    assert.equal((await f.backfill.summary(f.context))?.counts.saved, 1);
    await f.db.collection('installations').updateOne({}, { $set: { botUserId: 'UYETI' } });
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: true } });
    const ledger = createNationEntryProvider({
      db: f.db,
      client: f.client,
      foundation: { ...f.contexts, ...f.configuration },
      now: f.now,
    });
    await f.db.collection('nationEntryBindings').updateOne(
      {},
      {
        $unset: { quiet: '', manual: '', nextRefreshAt: '' },
      },
    );
    const auto = await f.contexts.resolveAutomationContext('TONE');
    const savedEntry = await f.db.collection('entries').findOne();
    assert.ok(savedEntry);
    assert.equal(await ledger.suppressAutomaticSummary(auto, savedEntry.entryId, 30), true);
    assert.equal(await ledger.suppressAutomaticSummary(auto, crypto.randomUUID(), 30), false);
    await assert.rejects(ledger.suppressAutomaticSummary(f.context, savedEntry.entryId, 30));
    const refresh = createManualLinkRefresh({
      ledger,
      entries: f.entries,
      contexts: f.contexts,
      configuration: f.configuration,
      api: f.api,
      directory: f.directory,
      slack: async () => f.slack,
      now: f.now,
    });
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 10.5,
      observed_at: '2026-11-23T05:30:00Z',
    };
    f.tick(360000);
    await refresh.runOnce();
    const entry = await f.db.collection('entries').findOne();
    assert.equal(entry?.temperatureF, 11);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 2);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
    assert.equal(f.writes(), 0);
    f.tick(360000);
    await refresh.runOnce();
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 2);
    const get = f.api.get.bind(f.api);
    f.api.get = async (path: string) =>
      path.includes('/attendance/')
        ? {
            attendance: [
              {
                userId: 2,
                eventInstanceId: 30,
                isPlanned: false,
                user: { id: 2, f3Name: 'Official attendee' },
                attendanceType: 'pax',
              },
            ],
          }
        : get(path);
    f.tick(360000);
    await refresh.runOnce();
    const updated = await f.entries.getEntry(f.context, String(entry?.entryId));
    assert.deepEqual(updated.paxUserIds, ['UOTHER']);
    assert.deepEqual(updated.sourceQUserIds, []);
    assert.equal(updated.version, 3);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 30,
      observed_at: '2026-11-23T05:30:00Z',
    };
    f.tick(360000);
    await refresh.runOnce();
    assert.equal((await f.entries.getEntry(f.context, updated.entryId)).version, 3);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    f.tick(360000);
    await refresh.runOnce();
    assert.equal((await f.entries.getEntry(f.context, updated.entryId)).temperatureF, 30);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 4);
    await f.db.collection('entries').updateOne({}, { $set: { status: 'archived' } });
    f.tick(360000);
    await refresh.runOnce();
    assert.equal((await f.entries.getEntry(f.context, updated.entryId)).status, 'archived');
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 4);
    assert.equal(await f.db.collection('messageOutbox').countDocuments(), 0);
    f.tick(360000);
    const oldLease = await ledger.nextManualRefresh();
    assert.ok(oldLease);
    f.tick(120001);
    const replacementLease = await ledger.nextManualRefresh();
    assert.ok(replacementLease);
    await assert.rejects(
      f.client.withSession((session) =>
        session.withTransaction(() => ledger.fenceManualRefresh(auto, oldLease, session)),
      ),
      /SOURCE_CHANGED/,
    );
    await ledger.finishManualRefresh(auto, oldLease, 300000);
    assert.equal(
      (await f.db.collection('nationEntryBindings').findOne())?.refreshLeaseId,
      replacementLease.refreshLeaseId,
    );
  } finally {
    await f.harness.close();
  }
});
