import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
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
        ['UZERO', 0, 0],
      ],
    );
    assert.equal(points.shareable, true);
    assert.equal(points.entryCount, 3);
    const cold = await s.reports.create(s.context, { type: 'cold' });
    assert.deepEqual(
      cold.rows.map((r) => r.cold),
      [1, 1, 1],
    );
    assert.deepEqual(
      cold.rows.map((r) => r.rank),
      [1, 1, 1],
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
    await assert.rejects(s.reports.get(s.other, me.pageId), /REPORT_REFRESH_REQUIRED/);
    await assert.rejects(
      s.reports.create(s.context, { type: 'ao', aoSelector: 'foreign' }),
      /REPORT_AO_UNKNOWN/,
    );
    const rendered = renderCompetitionReport(ao);
    assert.ok(rendered.text.includes('regional points'));
    assert.ok(rendered.text.includes('AO total: 4'));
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
    assert.ok(first.next);
    const second = await s.reports.get(s.context, first.next);
    assert.equal(second.start, 21);
    assert.equal(second.end, 25);
    assert.equal(second.rows[0].rank, 1);
    assert.ok(second.previous);
    assert.equal((await s.reports.get(s.context, second.previous)).start, 1);
    await assert.rejects(s.reports.get(s.other, first.next), /REPORT_REFRESH_REQUIRED/);
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $inc: { mutationFence: 1 } });
    await assert.rejects(s.reports.get(s.context, first.pageId), /READ_REFRESH_REQUIRED/);
    const fresh = await s.reports.refresh(s.context, first.pageId);
    assert.equal(fresh.query.selector, 'test');
    assert.equal(fresh.channelId, 'CAO');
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
