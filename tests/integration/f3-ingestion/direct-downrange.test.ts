import assert from 'node:assert/strict';
import test from 'node:test';
import { nationEditFixture } from '../../fixtures/nation-edit.ts';

for (const destination of ['CDR', 'CAO'])
  test(`direct downrange creation to ${destination === 'CDR' ? 'downrange' : 'a configured AO without a downrange channel'} needs no placeholder or cross-post`, async () => {
    const f = await nationEditFixture();
    try {
      await f.db
        .collection('regionConfigurations')
        .updateOne({}, { $set: { downrangeChannelId: destination === 'CDR' ? 'CDR' : null } });
      f.directory.set({
        ...f.config,
        f3NationRegionId: 99,
        regionName: 'Foreign Region',
        aos: [{ ...f.config.aos[0], f3NationAoId: 88, name: 'Foreign AO' }],
      });
      f.detail.orgId = 88;
      f.detail.org = { id: 88, parentId: 99, name: 'Foreign AO' };
      f.detail.slackChannels = { backblast: { channelId: 'CFOREIGN' } };
      Object.assign(f.detail, { location: { latitude: 40.7128, longitude: -74.006 } });
      f.detail.meta.weather = {
        status: 'captured',
        source: 'nws',
        temperature_f: 20.5,
        observed_at: '2026-11-23T10:30:00Z',
      };
      const target = {
        kind: 'direct' as const,
        channelId: destination,
        regionId: 99,
        aoId: 88,
        localDate: '2026-11-23',
        eventInstanceId: 30,
      };
      const preview = await f.edits.preview(f.context, target);
      assert.equal(await f.db.collection('entries').countDocuments(), 0);
      assert.equal(preview.workout.base.timezone, 'America/New_York');
      assert.equal(preview.workout.base.source.channelId, 'CFOREIGN');
      assert.equal(preview.workout.base.destinationChannelId, destination);
      await f.edits.submit(f.context, preview.request);
      await f.edits.runOnce();
      const result = await f.edits.result(f.context, preview.request.operationId);
      assert.equal(result.status, 'succeeded');
      assert.ok(result.entryId);
      const entry = await f.entries.getEntry(f.context, result.entryId);
      assert.equal(entry.regionId, f.context.regionId);
      assert.equal(entry.nationReference?.regionId, 99);
      assert.deepEqual(entry.paxUserIds, ['UPAX']);
      assert.equal(entry.temperatureSnapshot.temperatureF, 20.5);
      assert.equal(entry.nationReference?.source.channelId, 'CFOREIGN');
      assert.equal(
        (await f.entries.getSummaryState(f.context, entry.entryId)).channelId,
        destination,
      );
      assert.equal(f.writes(), 0);
      assert.equal(await f.db.collection('entries').countDocuments(), 1);
      await assert.rejects(f.edits.preview(f.context, target), /NATION_ENTRY_ALREADY_EXISTS/);
      await assert.rejects(
        f.edits.preview(f.context, { ...target, channelId: 'CUNCONFIGURED' }),
        /SOURCE_CONFIGURATION_CHANGED/,
      );
    } finally {
      await f.harness.close();
    }
  });

test('direct downrange missing-weather completion keeps the upstream-first correction path and respects a season locked after preview', async () => {
  const f = await nationEditFixture();
  try {
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { downrangeChannelId: 'CDR' } });
    f.directory.set({
      ...f.config,
      f3NationRegionId: 99,
      regionName: 'Foreign Region',
      aos: [{ ...f.config.aos[0], f3NationAoId: 88, name: 'Foreign AO' }],
    });
    f.detail.orgId = 88;
    f.detail.org = { id: 88, parentId: 99, name: 'Foreign AO' };
    f.detail.slackChannels = { backblast: { channelId: 'CFOREIGN' } };
    Object.assign(f.detail, { location: { latitude: 40.7128, longitude: -74.006 } });
    delete f.detail.meta.weather;
    const target = {
      kind: 'direct' as const,
      channelId: 'CDR',
      regionId: 99,
      aoId: 88,
      localDate: '2026-11-23',
      eventInstanceId: 30,
    };
    await assert.rejects(f.edits.preview(f.context, target), /NATION_WEATHER_REQUIRED/);
    const stale = await f.edits.preview(f.context, target, 15.5);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    await f.edits.submit(f.context, stale.request);
    await f.edits.runOnce();
    assert.notEqual(
      (await f.edits.result(f.context, stale.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    const reviewed = await f.edits.preview(f.context, target, 15.5);
    await f.edits.submit(f.context, reviewed.request);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, reviewed.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 1);
    assert.equal(f.detail.meta.weather?.temperature_f, 15.5);
    assert.equal(f.detail.meta.weather?.source, 'manual');
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
  } finally {
    await f.harness.close();
  }
});
