import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { createLedgerReportReads } from '../../../src/modules/entry-ledger/report-reads.ts';
import { createAutomationDrafts } from '../../../src/modules/reporting/automation-drafts.ts';
import { createAutomationEngine } from '../../../src/modules/reporting/automation-engine.ts';
import {
  createAutomationStore,
  provisionAutomationIndexes,
} from '../../../src/modules/reporting/automation-store.ts';
import { isAutomationContext } from '../../../src/modules/workspace-foundation/context.ts';
import { createOperationDispatcher } from '../../../src/modules/workspace-foundation/dispatcher.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

async function fixture() {
  const s = await manualDatabase();
  let clock = new Date('2026-11-23T12:00Z');
  const now = () => clock;
  await provisionAutomationIndexes(s.db);
  await s.db
    .collection('installations')
    .updateOne({ _id: 'TONE' }, { $set: { botUserId: 'UBOT' } });
  const ledger = createLedgerReportReads({
    db: s.db,
    client: s.client,
    authorize: async (c) => {
      await s.contexts.assertActive(c);
    },
    readConfigured: s.configuration.readConfigured,
    now,
  });
  const catalog = async (c: Parameters<typeof s.configuration.assertConfigured>[0]) => ({
    config: await s.configuration.assertConfigured(c),
    seasons: await s.seasons.listSeasons(c),
  });
  const posts: unknown[] = [];
  let postError: unknown;
  let beforePost: (() => Promise<void>) | undefined;
  let destinationAllowed = true;
  const authorize = async (_c: unknown, channel: string) => {
    if (!destinationAllowed || (channel !== 'CLOCAL' && channel !== 'CSECOND'))
      throw new Error('CHANNEL_FORBIDDEN');
  };
  const engine = createAutomationEngine({
    db: s.db,
    client: s.client,
    contexts: s.contexts,
    configuration: s.configuration,
    catalog,
    ledger,
    operations: s.operations,
    authorize,
    now,
    async preparePost(c, channel, message) {
      assert.ok(isAutomationContext(c));
      await beforePost?.();
      return () => {
        posts.push({ channel, message });
        return postError ? Promise.reject(postError) : Promise.resolve({ ts: `1.${posts.length}` });
      };
    },
  });
  const store = createAutomationStore({
    db: s.db,
    contexts: s.contexts,
    catalog,
    authorize,
    validatePreview: engine.preview,
    now,
    async fence(c, id, revision, session) {
      await s.configuration.assertConfigured(c, revision, session);
      await ledger.fenceRead(c, id, session);
    },
  });
  const dispatcher = createOperationDispatcher({
    repository: s.operations,
    handlers: { 'scheduled-report': engine.deliver },
  });
  const input = {
    name: 'Daily standings',
    seasonId: s.seasonId,
    channelId: 'CLOCAL',
    sections: [{ type: 'leaderboard' as const, details: [], rowLimit: 20 }],
    frequency: 'daily' as const,
    localTime: '12:01',
    timezone: 'UTC',
    state: 'enabled' as const,
  };
  return {
    ...s,
    store,
    engine,
    dispatcher,
    input,
    posts,
    now,
    setTime(value: string) {
      clock = new Date(value);
    },
    failPost(value: unknown) {
      postError = value;
    },
    beforePost(fn: () => Promise<void>) {
      beforePost = fn;
    },
    blockDestination() {
      destinationAllowed = false;
    },
  };
}
test('independent admin schedules persist audit; concurrent schedulers coalesce misses and send one occurrence with automation OFF', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    await assert.rejects(s.store.save(s.other, crypto.randomUUID(), s.input, 0), /FORBIDDEN/);
    await assert.rejects(
      s.store.save(s.context, id, { ...s.input, channelId: 'CFOREIGN' }, 1),
      /CHANNEL_FORBIDDEN/,
    );
    await assert.rejects(s.store.get(s.other, id), /FORBIDDEN/);
    await assert.rejects(s.store.save(s.context, id, s.input, 0), /VERSION_CONFLICT/);
    assert.equal(await s.db.collection('reportAutomationAudit').countDocuments(), 1);
    s.setTime('2026-11-26T13:00Z');
    await Promise.all([s.engine.tick(), s.engine.tick()]);
    const runs = await s.store.history(s.context, id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].occurrence, '2026-11-26T12:01');
    assert.equal(runs[0].late, true);
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    assert.equal((await s.store.history(s.context, id))[0].status, 'sent');
    const second = crypto.randomUUID();
    await s.store.save(s.context, second, { ...s.input, channelId: 'CSECOND' }, 0);
    assert.equal((await s.store.list(s.context)).length, 2);
    assert.equal(await s.db.collection('entries').countDocuments(), 0);
  } finally {
    await s.harness.close();
  }
});
test('pause, season cutoff, stale snapshots and unknown Slack outcomes cannot initiate obsolete or duplicate scheduled posts', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    await s.store.save(s.context, id, { ...s.input, state: 'paused' }, 1);
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    await s.store.save(s.context, id, s.input, 2);
    s.setTime('2026-11-24T13:00Z');
    await s.engine.tick();
    s.failPost(new Error('Remote timeout'));
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    assert.equal((await s.store.history(s.context, id))[0].status, 'uncertain');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    s.setTime('2027-01-01T00:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    await assert.rejects(s.store.save(s.context, id, s.input, 3), /SEASON_ENDED/);
  } finally {
    await s.harness.close();
  }
});

test('independent daily regional and weekly AO schedules run in their own destinations and pause independently', async () => {
  const s = await fixture();
  try {
    const regional = crypto.randomUUID(),
      ao = crypto.randomUUID();
    await s.store.save(s.context, regional, s.input, 0);
    await s.store.save(
      s.context,
      ao,
      {
        ...s.input,
        name: 'AO weekly',
        channelId: 'CSECOND',
        frequency: 'weekly',
        weekday: 1,
        sections: [{ type: 'cold', aoId: s.aoId, details: ['points'], rowLimit: 20 }],
      },
      0,
    );
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    s.setTime('2026-11-23T13:00:02Z');
    await s.dispatcher.runOnce();
    assert.deepEqual(
      new Set(s.posts.map((p) => (p as { channel: string }).channel)),
      new Set(['CLOCAL', 'CSECOND']),
    );
    assert.equal((await s.store.history(s.context, regional)).length, 1);
    assert.equal((await s.store.history(s.context, ao)).length, 1);
    await s.store.stop(s.context, regional, 1, 'paused');
    s.setTime('2026-11-30T13:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 3);
    assert.equal((s.posts[2] as { channel: string }).channel, 'CSECOND');
  } finally {
    await s.harness.close();
  }
});

test('final publication fences reject corrections, pauses and exact cutoff changes after rendering', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    s.beforePost(async () => {
      await s.entries.saveEntry(
        s.context,
        {
          reference: {
            aoId: s.aoId,
            localDate: '2026-11-23',
            localStartTime: '05:30',
            timezone: 'UTC',
            paxUserIds: ['UOTHER'],
          },
          temperatureF: 20,
          reason: 'Concurrent report correction',
        },
        0,
        1,
        'race-save',
      );
    });
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    assert.equal((await s.store.history(s.context, id))[0].status, 'deferred');
    const job = await s.db.collection('operationalJobs').findOne({ type: 'scheduled-report' });
    assert.equal(job?.status, 'pending');
    await s.db
      .collection('operationalJobs')
      .updateOne({ _id: job?._id }, { $set: { availableAt: new Date(0) } });
    s.setTime('2026-11-23T13:00:02Z');
    s.beforePost(async () => {
      await s.store.stop(s.context, id, 1, 'paused');
    });
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    await s.store.save(s.context, id, s.input, 2);
    s.setTime('2026-12-31T23:59Z');
    await s.engine.tick();
    s.beforePost(async () => {
      s.setTime('2027-01-01T00:00Z');
    });
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    assert.equal((await s.store.history(s.context, id))[0].resultCode, 'AUTOMATION_SEASON_ENDED');
  } finally {
    await s.harness.close();
  }
});

test('season changes preview scheduling effects, invalidate pending occurrences and resume enabled schedules after an extension', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    const pausedId = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    await s.store.save(
      s.context,
      pausedId,
      { ...s.input, name: 'Paused history', state: 'paused' },
      0,
    );
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    const effects = await s.contexts.withAdminCommit(s.context, (session) =>
      s.store.seasonImpact(
        s.context,
        s.seasonId,
        { startDate: '2026-11-24', endDate: '2026-12-30' },
        session,
      ),
    );
    assert.match(effects, /2 scheduled reports/);
    assert.match(effects, /1 pending occurrences/);
    assert.match(effects, /Paused history: paused/);
    await s.seasons.configureSeason(
      s.context,
      {
        selector: 'test',
        label: 'Test',
        timezone: 'UTC',
        startDate: '2026-11-24',
        endDate: '2026-12-30',
      },
      1,
      'shorten',
      'Review schedule bounds',
      s.seasonId,
    );
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    s.setTime('2026-12-31T13:00Z');
    await s.engine.tick();
    assert.equal((await s.store.history(s.context, id)).length, 1);
    await s.seasons.configureSeason(
      s.context,
      {
        selector: 'test',
        label: 'Test',
        timezone: 'UTC',
        startDate: '2026-11-24',
        endDate: '2027-01-03',
      },
      2,
      'extend',
      'Explicit extension',
      s.seasonId,
    );
    s.setTime('2026-12-31T13:02Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    assert.equal((await s.store.history(s.context, pausedId)).length, 0);
  } finally {
    await s.harness.close();
  }
});

test('region-owned schedules retain locked reads, defer recalculation, reject foreign tenants and survive creator role changes', async () => {
  const s = await fixture();
  try {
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
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    await assert.rejects(s.store.get(foreign, id), /NOT_FOUND/);
    assert.equal((await s.store.list(foreign)).length, 0);
    await s.seasons.setSeasonLock(
      s.context,
      s.seasonId,
      true,
      1,
      'lock-report',
      'Freeze entries, allow reports',
    );
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 1);
    const run = (await s.store.history(s.context, id))[0];
    assert.equal((await s.engine.sharedRun(s.other, run._id, 'CLOCAL', '1.1')).automationId, id);
    await assert.rejects(s.engine.sharedRun(s.other, run._id, 'CLOCAL', '1.999'), /NOT_FOUND/);
    await assert.rejects(s.engine.sharedRun(foreign, run._id, 'CLOCAL', '1.1'), /NOT_FOUND/);
    await s.db
      .collection('regions')
      .updateOne({ teamId: 'TONE' }, { $set: { adminUserIds: ['UNEW'] } });
    s.setTime('2026-11-24T13:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 2);
    const pending = crypto.randomUUID();
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $set: { pendingScoringOperationId: pending } });
    s.setTime('2026-11-25T13:00Z');
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 2);
    assert.equal(
      (await s.db.collection('reportAutomationRuns').findOne({ occurrence: '2026-11-25T12:01' }))
        ?.status,
      'deferred',
    );
  } finally {
    await s.harness.close();
  }
});

test('save receipts recover lost acknowledgments without overwriting later edits and MongoDB rolls back failed audit writes', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    const key = `automation-save:${crypto.randomUUID()}`;
    await s.store.save(s.context, id, s.input, 0, key);
    assert.equal((await s.store.save(s.context, id, s.input, 0, key)).row.version, 1);
    await assert.rejects(
      s.store.save(s.context, id, { ...s.input, name: 'Forged replay' }, 0, key),
      /CONFLICT/,
    );
    await s.db
      .collection('reportAutomationAudit')
      .createIndexes([{ key: { actorUserId: 1 }, unique: true }]);
    await assert.rejects(
      s.store.save(s.context, id, { ...s.input, name: 'Must roll back' }, 1),
      /E11000/,
    );
    assert.equal((await s.store.get(s.context, id)).input.name, s.input.name);
    assert.equal((await s.store.get(s.context, id)).version, 1);
    await s.db.collection('reportAutomationAudit').dropIndex('actorUserId_1');
    await s.store.stop(s.context, id, 1, 'paused');
    s.setTime('2027-01-02T00:00Z');
    assert.equal((await s.store.save(s.context, id, s.input, 0, key)).row.version, 1);
    assert.equal((await s.store.get(s.context, id)).version, 2);
    assert.equal((await s.store.get(s.context, id)).input.state, 'paused');
  } finally {
    await s.harness.close();
  }
});

test('destination revocation blocks a post; failed setup and destinations still permit pausing or archiving', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    s.beforePost(async () => {
      s.blockDestination();
    });
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    assert.equal((await s.store.history(s.context, id))[0].status, 'failed');
    s.directory.set({ ...s.config, aos: [] });
    await s.store.stop(s.context, id, 1, 'paused');
    await s.store.stop(s.context, id, 2, 'archived');
    assert.equal((await s.store.get(s.context, id)).input.state, 'archived');
  } finally {
    await s.harness.close();
  }
});

test('explicit Slack rate limits retry the same occurrence once permitted, without duplicating its durable intent', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    s.failPost({ retryAfter: 1 });
    await s.dispatcher.runOnce();
    assert.equal((await s.store.history(s.context, id))[0].status, 'deferred');
    assert.equal(
      (await s.db.collection('operationalJobs').findOne({ type: 'scheduled-report' }))?.status,
      'pending',
    );
    s.failPost(undefined);
    s.setTime('2026-11-23T13:00:02Z');
    await s.db
      .collection('operationalJobs')
      .updateOne({ type: 'scheduled-report' }, { $set: { availableAt: new Date(0) } });
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 2); // First attempt was explicitly rejected, second confirmed.
    assert.equal((await s.store.history(s.context, id)).length, 1);
    assert.equal((await s.store.history(s.context, id))[0].status, 'sent');
  } finally {
    await s.harness.close();
  }
});

test('lease renewal is owner-bound and an obsolete worker cannot send or overwrite the replacement worker outcome', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    const old = await s.operations.claim();
    assert.ok(old);
    assert.equal(await s.operations.renew({ ...old, leaseId: crypto.randomUUID() }), false);
    assert.equal(await s.operations.renew(old), true);
    await s.db
      .collection('operationalJobs')
      .updateOne({ _id: old._id }, { $set: { leaseUntil: new Date(0) } });
    const current = await s.operations.claim();
    assert.ok(current);
    assert.notEqual(current.leaseId, old.leaseId);
    assert.equal(await s.operations.renew(old), false);
    await assert.rejects(s.engine.deliver(old), /LEASE_LOST/);
    assert.equal(s.posts.length, 0);
    assert.equal((await s.store.history(s.context, id))[0].status, 'queued');
    s.setTime('2026-11-23T13:00:02Z');
    const result = await s.engine.deliver(current);
    assert.equal(result.status, 'succeeded');
    await s.operations.finish(current, {
      status: 'succeeded',
      resultCode: 'AUTOMATION_SENT',
      resultRef: '1.1',
    });
    await s.engine.deliver(old);
    assert.equal(s.posts.length, 1);
    assert.equal((await s.store.history(s.context, id))[0].status, 'sent');
  } finally {
    await s.harness.close();
  }
});

test('editor cancellation is actor/modal-bound while accepted save payloads survive editing expiry and restart', async () => {
  const s = await fixture();
  try {
    const drafts = createAutomationDrafts(s.db, s.now);
    const cancelled = await drafts.create(
      s.context,
      { name: '' },
      undefined,
      0,
      'VEDITOR',
      'VMODAL',
    );
    const foreign = await drafts.create(s.other, { name: '' }, undefined, 0, 'VOTHER', 'VMODAL');
    await assert.rejects(drafts.get(s.other, cancelled._id), /EXPIRED/);
    const previewJob = {
      payloadRef: JSON.stringify({ id: cancelled._id, version: cancelled.version }),
      teamId: s.context.teamId,
      regionId: s.context.regionId,
    };
    assert.equal((await drafts.preview(previewJob)).actorUserId, 'UADMIN');
    await assert.rejects(
      drafts.preview({ ...previewJob, regionId: crypto.randomUUID() }),
      /EXPIRED/,
    );
    await drafts.put(s.context, cancelled, { reviewed: false });
    await assert.rejects(drafts.preview(previewJob), /EXPIRED/);
    await drafts.discardModal(s.context, 'VMODAL');
    await assert.rejects(drafts.get(s.context, cancelled._id), /EXPIRED/);
    assert.equal((await drafts.get(s.other, foreign._id)).actorUserId, 'UOTHER');
    const editing = await drafts.create(s.context, s.input, undefined, 0, 'VEDITOR2', 'VMODAL2');
    const session = s.client.startSession();
    try {
      await session.withTransaction(async () => {
        await s.operations.enqueue(
          s.context,
          {
            operationKey: `automation-save:${editing._id}`,
            type: 'automation-save',
            payloadRef: editing._id,
          },
          session,
        );
        await drafts.put(s.context, editing, { status: 'queued' }, session);
      });
    } finally {
      await session.endSession();
    }
    assert.equal(
      (await s.db.collection('reportAutomationDrafts').findOne({ _id: editing._id as never }))
        ?.expiresAt,
      undefined,
    );
    s.setTime('2026-11-25T13:00Z');
    const recovered = createAutomationDrafts(s.db, s.now);
    const payload = {
      payloadRef: editing._id,
      teamId: s.context.teamId,
      regionId: s.context.regionId,
    };
    assert.equal((await recovered.queued(payload)).status, 'queued');
    await recovered.discardModal(s.context, 'VMODAL2');
    assert.equal((await recovered.queued(payload)).status, 'queued');
    await assert.rejects(
      recovered.queued({ ...payload, regionId: crypto.randomUUID() }),
      /EXPIRED/,
    );
  } finally {
    await s.harness.close();
  }
});

test('saved definitions and send uncertainty survive an actually killed writer without automatic reposting', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    s.setTime('2026-11-23T13:00Z');
    await s.engine.tick();
    const child = spawn(process.execPath, ['tests/fixtures/automation-crash-worker.ts'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        SCHEDULE_TEST_URI: s.harness.uri,
        SCHEDULE_TEST_DATABASE: s.db.databaseName,
        SCHEDULE_TEST_NOW: s.now().toISOString(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      output += String(chunk);
    });
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, null, output);
    assert.equal(signal, 'SIGKILL', output);
    const raw = await s.db.collection('operationalJobs').findOne({ type: 'scheduled-report' });
    assert.equal(raw?.status, 'sending');
    await s.operations.claim(new Date(Date.now() + 60000));
    assert.equal(
      (await s.db.collection('operationalJobs').findOne({ type: 'scheduled-report' }))?.status,
      'uncertain',
    );
    await s.engine.tick();
    await s.dispatcher.runOnce();
    assert.equal(s.posts.length, 0);
    assert.equal((await s.store.list(s.context))[0].input.name, s.input.name);
  } finally {
    await s.harness.close();
  }
});

test('resume validates destination and season; unarchive restores paused with version, tenant, capacity and audit fences', async () => {
  const s = await fixture();
  try {
    const id = crypto.randomUUID();
    await s.store.save(s.context, id, s.input, 0);
    await s.store.stop(s.context, id, 1, 'paused');
    const resumed = await s.store.reactivate(s.context, id, 2, 'resume');
    assert.equal(resumed.input.state, 'enabled');
    assert.equal(resumed.version, 3);
    await assert.rejects(s.store.reactivate(s.context, id, 2, 'resume'), /CONFLICT/);
    await s.store.stop(s.context, id, 3, 'paused');
    s.setTime('2027-03-01T00:00Z');
    await assert.rejects(s.store.reactivate(s.context, id, 4, 'resume'), /SEASON_ENDED/);
    s.setTime('2026-11-23T13:00Z');
    s.blockDestination();
    await assert.rejects(s.store.reactivate(s.context, id, 4, 'resume'), /CHANNEL_FORBIDDEN/);
    await s.store.stop(s.context, id, 4, 'archived');
    assert.equal((await s.store.list(s.context)).length, 0);
    assert.equal((await s.store.list(s.context, true)).length, 1);
    const archived = await s.store.get(s.context, id);
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN2',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN2',
      appId: 'AAPP',
    });
    await assert.rejects(s.store.reactivate(foreign, id, 5, 'unarchive'), /NOT_FOUND/);
    // Restoring does not require working destination access and never activates delivery.
    const outcomes = await Promise.allSettled([
      s.store.reactivate(s.context, id, 5, 'unarchive'),
      s.store.reactivate(s.context, id, 5, 'unarchive'),
    ]);
    assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
    assert.equal((await s.store.get(s.context, id)).input.state, 'paused');
    assert.equal(
      await s.db
        .collection('reportAutomationAudit')
        .countDocuments({ automationId: id, version: 6 }),
      1,
    );
    await s.store.stop(s.context, id, 6, 'archived');
    // A restored report consumes an active-list slot just like a newly created report.
    await s.db.collection('reportAutomations').insertMany(
      Array.from({ length: 40 }, () => ({
        ...archived,
        _id: crypto.randomUUID(),
        input: { ...archived.input, state: 'paused' },
      })),
    );
    await assert.rejects(s.store.reactivate(s.context, id, 7, 'unarchive'), /LIST_FULL/);
    assert.equal((await s.store.get(s.context, id)).input.state, 'archived');
    assert.equal(
      await s.db
        .collection('reportAutomationAudit')
        .countDocuments({ automationId: id, version: 8 }),
      0,
    );
  } finally {
    await s.harness.close();
  }
});
