import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import { createLedgerReportReads } from '../../../src/modules/entry-ledger/report-reads.ts';
import { renderCompetitionReport } from '../../../src/modules/reporting/report-view.ts';
import {
  createCompetitionReports,
  provisionCompetitionReportIndexes,
} from '../../../src/modules/reporting/reports.ts';
import { createReportSharing } from '../../../src/modules/reporting/share.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

async function fixture() {
  const s = await manualDatabase();
  await provisionCompetitionReportIndexes(s.db);
  const ledger = createLedgerReportReads({
    db: s.db,
    client: s.client,
    authorize: s.contexts.assertActive,
    readConfigured: s.configuration.readConfigured,
    now: () => s.now,
  });
  const reports = createCompetitionReports({
    db: s.db,
    ledger,
    now: () => s.now,
    lookupLabels: async (c, ids) =>
      ids.map((userId) => ({ teamId: c.teamId, userId, label: 'Same', inactive: false })),
  });
  let count = 0;
  async function save(ids: string[], aoId = s.aoId, temperature = '20', date = '2026-11-23') {
    const reference = {
      aoId,
      localDate: date,
      localStartTime: `05:${String(count++).padStart(2, '0')}`,
      timezone: 'UTC',
      paxUserIds: ids,
    };
    return s.entries.saveEntry(
      s.context,
      { reference, temperatureF: temperature, reason: 'Report fixture' },
      0,
      1,
      randomUUID(),
    );
  }
  let denied = false;
  let unknown = false;
  let posts = 0;
  const sharing = createReportSharing({
    db: s.db,
    reports,
    operations: s.operations,
    now: () => s.now,
    resolve: async (teamId, actorUserId) =>
      s.contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: 'AAPP' }),
    authorize: async () => {
      if (denied) throw new Error('ACCESS_DENIED');
    },
    post: async (_c, channel, message) => {
      posts++;
      assert.equal(channel, 'CAO');
      assert.ok(!JSON.stringify(message).includes('yeti_report_share'));
      if (unknown) throw new Error('timeout');
      return { ts: '123.0001' };
    },
  });
  return {
    ...s,
    reports,
    ledger,
    sharing,
    save,
    deny() {
      denied = true;
    },
    uncertain() {
      unknown = true;
    },
    postCount: () => posts,
  };
}
test('all report types use consistent active local facts, published points, exact thresholds, personal actor and AO context', async () => {
  const s = await fixture();
  try {
    const emptyAos = await s.reports.create(s.context, { type: 'aos' });
    assert.equal(emptyAos.rows.length, 2);
    assert.ok(emptyAos.rows.every((row) => row.points === 0));
    assert.equal(emptyAos.showAll, undefined);
    await s.save(['UADMIN', 'UTWO']);
    await s.save(['UTWO'], s.otherAoId, '33');
    const zero = await s.save(['UZERO'], s.aoId, '32');
    await s.db
      .collection('entries')
      .updateOne({ entryId: zero.entryId }, { $set: { pointsPerPax: 0 } });
    const archived = await s.save(['UARCHIVED']);
    await s.db
      .collection('entries')
      .updateOne({ entryId: archived.entryId }, { $set: { status: 'archived' } });
    const points = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    assert.deepEqual(
      points.rows.map((r) => [r.id, r.points, r.days]),
      [
        ['UTWO', 4, 1],
        ['UADMIN', 2, 1],
      ],
    );
    assert.equal(points.shareable, true);
    assert.equal(points.entryCount, 3);
    const cold = await s.reports.create(s.context, { type: 'cold' });
    assert.deepEqual(
      cold.rows.map((r) => r.cold),
      [1, 1],
    );
    assert.deepEqual(
      cold.rows.map((r) => r.rank),
      [1, 1],
    );
    const ao = await s.reports.create(s.context, { type: 'ao', aoSelector: 'Test AO' });
    assert.equal(ao.aoTotal, 4);
    assert.equal(ao.rows.find((r) => r.id === 'UTWO')?.regionalPoints, 4);
    const scoped = await s.reports.create(s.context, { type: 'cold', aoSelector: 'Test-AO' });
    assert.equal(scoped.aoTotal, 4);
    const aos = await s.reports.create(s.context, { type: 'aos' });
    assert.deepEqual(
      aos.rows.map((r) => r.points),
      [4, 2],
    );
    const me = await s.reports.create(s.context, { type: 'me' });
    assert.equal(me.personal?.id, 'UADMIN');
    assert.equal(me.personal?.points, 2);
    assert.equal(me.total, 1);
    assert.equal(me.rows.length, 0);
    assert.ok(me.showAll);
    assert.equal((await s.reports.expand(s.context, me.pageId)).rows.length, 1);
    await assert.rejects(s.reports.get(s.other, me.pageId), /REPORT_REFRESH_REQUIRED/);
    await assert.rejects(
      s.reports.create(s.context, { type: 'ao', aoSelector: 'foreign' }),
      /REPORT_AO_UNKNOWN/,
    );
    const rendered = renderCompetitionReport(ao);
    assert.ok(rendered.text.includes('total points'));
    assert.ok(rendered.text.includes('AO total*: 4'));
    assert.ok(!rendered.text.includes('<@'));
    await assert.rejects(s.sharing.request(s.context, me.pageId), /REPORT_SHARE_UNAVAILABLE/);
  } finally {
    await s.harness.close();
  }
});
test('stable opaque pages retain ranks, reject foreign access, expire and invalidate on season mutations', async () => {
  const s = await fixture();
  try {
    await s.save(Array.from({ length: 25 }, (_, i) => `U${i}`));
    const first = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    assert.equal(first.rows.length, 20);
    assert.ok(first.showAll);
    assert.equal(first.next, undefined);
    const second = await s.reports.expand(s.context, first.pageId);
    assert.equal(second.start, 1);
    assert.equal(second.end, 25);
    assert.equal(second.rows.length, 25);
    assert.equal(second.rows[20].rank, 1);
    assert.equal(second.previous, undefined);
    assert.equal(second.next, undefined);
    assert.equal(second.showAll, undefined);
    assert.equal((await s.reports.get(s.context, first.pageId)).rows.length, 20);
    await assert.rejects(s.reports.expand(s.other, first.pageId), /REPORT_REFRESH_REQUIRED/);
    await s.db
      .collection('competitionReportSnapshots')
      .updateOne({ _id: first.reportId }, { $unset: { presentationVersion: '' } });
    await assert.rejects(s.reports.get(s.context, first.pageId), /REPORT_REFRESH_REQUIRED/);
    const upgraded = await s.reports.refresh(s.context, first.pageId);
    assert.equal(upgraded.rows.length, 20);
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $inc: { mutationFence: 1 } });
    await assert.rejects(s.reports.get(s.context, upgraded.pageId), /READ_REFRESH_REQUIRED/);
    const fresh = await s.reports.refresh(s.context, second.pageId);
    assert.equal(fresh.query.selector, 'test');
    assert.equal(fresh.channelId, 'CAO');
    assert.equal(fresh.rows.length, 25);
    assert.equal(fresh.expanded, true);
    await s.db
      .collection('competitionReportPages')
      .updateOne({ _id: fresh.pageId }, { $set: { expiresAt: new Date(0) } });
    await assert.rejects(s.reports.get(s.context, fresh.pageId), /REPORT_REFRESH_REQUIRED/);
  } finally {
    await s.harness.close();
  }
});
test('Share is durable and deduplicated, rechecks freshness/access and quarantines unknown sends', async () => {
  const s = await fixture();
  try {
    await s.save(['UADMIN']);
    const page = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    const [one, two] = await Promise.all([
      s.sharing.request(s.context, page.pageId),
      s.sharing.request(s.context, page.pageId),
    ]);
    assert.equal(one._id, two._id);
    let job = await s.operations.claim(new Date());
    assert.ok(job);
    assert.equal(job.type, 'report-share');
    const result = await s.sharing.deliver(job);
    assert.equal(result.status, 'succeeded');
    await s.operations.finish(job, result);
    assert.equal((await s.sharing.request(s.context, page.pageId)).status, 'succeeded');
    assert.equal(s.postCount(), 1);
    await s.db.collection('slackDeliverySlots').deleteMany({});
    const stale = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    await s.sharing.request(s.context, stale.pageId);
    job = await s.operations.claim(new Date());
    assert.ok(job);
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $inc: { mutationFence: 1 } });
    assert.equal((await s.sharing.deliver(job)).status, 'failed');
    assert.equal(s.postCount(), 1);
    await s.operations.finish(job, { status: 'failed', resultCode: 'STALE' });
    // Advance slot without changing competition data.
    await s.db.collection('slackDeliverySlots').deleteMany({});
    const uncertain = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    await s.sharing.request(s.context, uncertain.pageId);
    s.uncertain();
    job = await s.operations.claim(new Date());
    assert.ok(job);
    const unknown = await s.sharing.deliver(job);
    assert.equal(unknown.status, 'uncertain');
    await s.operations.finish(job, unknown);
    assert.equal((await s.sharing.request(s.context, uncertain.pageId)).status, 'uncertain');
    assert.equal(await s.operations.claim(new Date(Date.now() + 60000)), null);
    assert.equal(s.postCount(), 2);
    s.deny();
    await assert.rejects(s.sharing.request(s.context, uncertain.pageId), /ACCESS_DENIED/);
  } finally {
    await s.harness.close();
  }
});
test('shared Show All opens fresh full results privately for an eligible viewer and verifies the published origin', async () => {
  const s = await fixture();
  try {
    await s.save(Array.from({ length: 25 }, (_, i) => `USHARE${i}`));
    const top = await s.reports.create(s.context, { type: 'leaderboard' }, 'CAO');
    await s.sharing.request(s.context, top.pageId);
    const job = await s.operations.claim(new Date());
    assert.ok(job);
    await assert.rejects(
      s.sharing.expandShared(s.other, top.pageId, { channelId: 'CAO', messageTs: '123.0001' }),
      /REPORT_SHARED_VIEW_UNAVAILABLE/,
    );
    const result = await s.sharing.deliver(job);
    assert.equal(result.status, 'succeeded');
    await s.operations.finish(job, result);
    const all = await s.sharing.expandShared(s.other, top.pageId, {
      channelId: 'CAO',
      messageTs: '123.0001',
    });
    assert.equal(all.rows.length, 25);
    assert.equal(all.expanded, true);
    assert.notEqual(all.pageId, top.pageId);
    await assert.rejects(s.reports.get(s.context, all.pageId), /REPORT_REFRESH_REQUIRED/);
    assert.equal(s.postCount(), 1);
    for (const origin of [
      { channelId: 'COTHER', messageTs: '123.0001' },
      { channelId: 'CAO', messageTs: '999.0001' },
    ])
      await assert.rejects(
        s.sharing.expandShared(s.other, top.pageId, origin),
        /REPORT_SHARED_VIEW_UNAVAILABLE/,
      );
    // Public query links survive short-lived private views, and regenerate with a new As of time.
    await s.db.collection('competitionReportSnapshots').deleteOne({ _id: top.reportId });
    await s.db.collection('competitionReportPages').deleteOne({ _id: top.pageId });
    assert.equal(
      (
        await s.sharing.expandShared(s.other, top.pageId, {
          channelId: 'CAO',
          messageTs: '123.0001',
        })
      ).rows.length,
      25,
    );
    assert.equal(await s.operations.getOutcome(s.context, 'missing-report'), undefined);
    await s.db.collection('installations').insertOne({
      _id: 'TFOREIGN',
      teamId: 'TFOREIGN',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TFOREIGN',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    assert.equal(await s.operations.getOutcome(foreign, job.operationKey), undefined);
    await assert.rejects(
      s.sharing.expandShared(foreign, top.pageId, { channelId: 'CAO', messageTs: '123.0001' }),
      /REPORT_SHARED_VIEW_UNAVAILABLE/,
    );
    s.deny();
    await assert.rejects(
      s.sharing.expandShared(s.other, top.pageId, { channelId: 'CAO', messageTs: '123.0001' }),
      /ACCESS_DENIED/,
    );
  } finally {
    await s.harness.close();
  }
});

test('the admin season target immediately updates reports and cannot change while locked', async () => {
  const s = await fixture();
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const old = await s.save(['UADMIN']);
    async function change(completionThreshold: number) {
      const loaded = await backend.load(s.context);
      assert.ok(loaded.configuration);
      const [season] = loaded.seasons;
      const proposal = {
        group: 'seasons' as const,
        selectedSeasonId: season.id,
        expectedRevision: loaded.configuration.revision,
        expectedSeasons: loaded.seasons.map(({ id, version }) => ({ id, version })),
        configuration: loaded.configuration,
        seasons: loaded.seasons.map((value) =>
          value.id === season.id ? { ...value, completionThreshold } : value,
        ),
      };
      await s.contexts.withAdminCommit(s.context, (session) =>
        backend.save(s.context, proposal, session),
      );
    }
    const before = await s.reports.create(s.context, { type: 'me' });
    assert.equal(before.personal?.remaining, 38);
    await change(2);
    await assert.rejects(s.reports.get(s.context, before.pageId), /REFRESH_REQUIRED/);
    const complete = await s.reports.create(s.context, { type: 'me' });
    assert.equal(complete.context.season.completionThreshold, 2);
    assert.equal(complete.personal?.remaining, 0);
    assert.match(renderCompetitionReport(complete).text, /✅/);
    const season = (await s.seasons.listSeasons(s.context))[0];
    const locked = await s.seasons.setSeasonLock(
      s.context,
      season.seasonId,
      true,
      season.version,
      randomUUID(),
      'Lock',
    );
    await assert.rejects(change(3), /SEASON_LOCKED/);
    assert.equal((await s.reports.create(s.context, { type: 'me' })).personal?.remaining, 0);
    await s.seasons.setSeasonLock(
      s.context,
      season.seasonId,
      false,
      locked.version,
      randomUUID(),
      'Reopen',
    );
    await change(3);
    const raised = await s.reports.create(s.context, { type: 'me' });
    assert.equal(raised.personal?.remaining, 1);
    assert.equal(raised.personal?.points, before.personal?.points);
    assert.doesNotMatch(renderCompetitionReport(raised).text, /✅/);
    assert.equal(
      await s.db.collection('entryRevisions').countDocuments({ entryId: old.entryId }),
      1,
    );
  } finally {
    await s.harness.close();
  }
});
