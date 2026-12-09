import assert from 'node:assert/strict';
import test from 'node:test';
import type { NationTarget } from '../../../src/modules/entry-capture/nation-target.ts';
import { createNationEntryProvider } from '../../../src/modules/entry-ledger/nation-entries.ts';
import { createManualLinkRefresh } from '../../../src/modules/f3-ingestion/manual-link-refresh.ts';
import { nationEditFixture } from '../../fixtures/nation-edit.ts';

test('search/attachment adopts a nonparticipating foreign AO into the current tenant, preserves manual history and selects downrange delivery', async () => {
  const f = await nationEditFixture();
  try {
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { downrangeChannelId: 'CDR' } });
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, timezone: 'UTC', offset: '+00:00' },
        temperatureF: 20,
        reason: 'Original manual entry',
      },
      0,
      1,
      'manual-to-link',
    );
    const old = await f.entries.getEntry(f.context, saved.entryId);
    await f.db.collection('entryMessageViews').insertOne({
      _id: `TONE:${f.context.regionId}:${saved.entryId}`,
      teamId: 'TONE',
      regionId: f.context.regionId,
      entryId: saved.entryId,
      status: 'idle',
      canonical: { channelId: 'CAO', messageTs: '1795400000.000050' },
      previous: [],
      version: 1,
    });
    f.directory.set({
      ...f.config,
      f3NationRegionId: 99,
      regionName: 'Foreign Region',
      aos: [{ ...f.config.aos[0], f3NationAoId: 88, name: 'Foreign AO' }],
    });
    f.detail.orgId = 88;
    f.detail.org = { id: 88, parentId: 99, name: 'Foreign AO' };
    Object.assign(f.detail, { location: { latitude: 40.7128, longitude: -74.006 } });
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 20.5,
      observed_at: '2026-11-23T10:30:00Z',
    };
    const get = f.api.get.bind(f.api);
    f.api.get = async (path) => {
      const result = await get(path);
      if (path.includes('/attendance/'))
        result.attendance.push({
          userId: 999,
          eventInstanceId: 30,
          isPlanned: false,
          user: { id: 999, f3Name: 'Visiting PAX' },
          attendanceTypes: [{ type: 'PAX' }],
        });
      return result;
    };
    const events = await f.workouts.events(99, 88, '2026-11-23');
    assert.deepEqual(
      events.map((e) => e.id),
      [30],
    );
    const target: NationTarget = {
      kind: 'attachment',
      channelId: 'CAO',
      messageTs: '1795400000.000050',
      entryId: saved.entryId,
      entryVersion: 1,
      eventInstanceId: 30,
      regionId: 99,
      aoId: 88,
      localDate: '2026-11-23',
    };
    const preview = await f.edits.preview(f.context, target);
    assert.equal(preview.workout.base.timezone, 'America/New_York');
    assert.equal(preview.workout.base.destinationChannelId, 'CDR');
    assert.equal(preview.impact.facts.workoutReference.localStartTime, '10:30');
    assert.equal(f.writes(), 0);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    const result = await f.edits.result(f.context, preview.request.operationId);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.entryId, saved.entryId);
    assert.equal(f.writes(), 0);
    const entry = await f.entries.getEntry(f.context, saved.entryId);
    assert.equal(entry.regionId, f.context.regionId);
    assert.equal(entry.nationReference?.regionId, 99);
    assert.equal(entry.workoutReference.aoId, 'nation:99:88');
    assert.deepEqual(entry.paxUserIds, ['UPAX']);
    assert.equal((await f.entries.getSummaryState(f.context, saved.entryId)).channelId, 'CDR');
    assert.deepEqual(
      (await f.db.collection('entryRevisions').findOne({ version: 2 }))?.before.temperatureSnapshot,
      old.temperatureSnapshot,
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 2);
    assert.equal(
      (await f.db.collection('messageOutbox').findOne({ operationKey: { $regex: '^nation:' } }))
        ?.destination,
      'CDR',
    );
    await assert.rejects(f.workouts.events(99, 20, '2026-11-23'), /NATION_EVENT_CHANGED/);
    await assert.rejects(
      f.workouts.load(f.context, { ...target, messageTs: '1.1' }),
      /SOURCE_CHANGED|VERSION_CONFLICT/,
    );
  } finally {
    await f.harness.close();
  }
});
test('manual official bindings refresh unlocked active facts with no Slack trigger, and stop network reads for OFF/locked/archived entries', async () => {
  const f = await nationEditFixture();
  try {
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, timezone: 'UTC', offset: '+00:00' },
        temperatureF: 20,
        reason: 'Manual entry',
      },
      0,
      1,
      'refresh-manual',
    );
    await f.db.collection('entryMessageViews').insertOne({
      _id: `TONE:${f.context.regionId}:${saved.entryId}`,
      teamId: 'TONE',
      regionId: f.context.regionId,
      entryId: saved.entryId,
      status: 'idle',
      canonical: { channelId: 'CAO', messageTs: '1795400000.000050' },
      previous: [],
      version: 1,
    });
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 20.5,
      observed_at: '2026-11-23T05:30:00Z',
    };
    const target: NationTarget = {
      kind: 'attachment',
      channelId: 'CAO',
      messageTs: '1795400000.000050',
      entryId: saved.entryId,
      entryVersion: 1,
      eventInstanceId: 30,
      regionId: 10,
      aoId: 20,
      localDate: '2026-11-23',
    };
    const preview = await f.edits.preview(f.context, target);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'succeeded',
    );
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
    let reads = 0;
    const get = f.api.get;
    const api = {
      async get(path: string) {
        reads++;
        return get(path);
      },
    };
    const refresh = createManualLinkRefresh({
      ledger,
      entries: f.entries,
      contexts: f.contexts,
      configuration: f.configuration,
      api,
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
    assert.ok(reads > 0);
    assert.equal((await f.entries.getEntry(f.context, saved.entryId)).temperatureF, 11);
    assert.equal(
      (await f.entries.getEntry(f.context, saved.entryId)).nationReference?.linkOrigin,
      'manual',
    );
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 3);
    f.tick(360000);
    await refresh.runOnce();
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 3);
    for (const condition of ['off', 'locked', 'archived']) {
      if (condition === 'off')
        await f.db
          .collection('regionConfigurations')
          .updateOne({}, { $set: { automaticBackblastRepliesEnabled: false } });
      if (condition === 'locked') {
        await f.db
          .collection('regionConfigurations')
          .updateOne({}, { $set: { automaticBackblastRepliesEnabled: true } });
        await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
      }
      if (condition === 'archived') {
        await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
        await f.db.collection('entries').updateOne({}, { $set: { status: 'archived' } });
      }
      reads = 0;
      f.tick(360000);
      if (condition === 'off') await assert.rejects(refresh.runOnce(), /DISABLED/);
      else await refresh.runOnce();
      assert.equal(reads, 0, condition);
      assert.equal(await f.db.collection('entryRevisions').countDocuments(), 3);
    }
  } finally {
    await f.harness.close();
  }
});
