import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationEntryProvider } from '../../../src/modules/entry-ledger/nation-entries.ts';
import { requireMember } from '../../../src/modules/workspace-foundation/members.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

async function setup() {
  const f = await manualDatabase();
  const provider = createNationEntryProvider({
    db: f.db,
    client: f.client,
    manual: true,
    now: () => f.now,
    foundation: {
      ...f.contexts,
      ...f.configuration,
      readManualConfiguration: f.configuration.assertConfigured,
      authorizeManual: async (c) => {
        await requireMember(c, c.actorUserId, f.slack, f.contexts.assertActive);
      },
    },
  });
  const input = {
    linkOrigin: 'manual' as const,
    eventInstanceId: 30,
    regionId: 10,
    aoId: 20,
    aoName: 'Test AO',
    localDate: '2026-11-23',
    localStartTime: '05:30',
    timezone: 'UTC',
    source: { channelId: 'CAO', messageTs: '1795400000.000001' },
    identities: [{ f3UserId: 1, userId: 'UPAX', isQ: true }],
    temperatureF: 20.5,
    weatherSource: 'nws' as const,
    observedAt: '2026-11-23T05:30:00Z',
    fetchedAt: f.now,
  };
  return { ...f, provider, input };
}
test('explicit F3 Nation App adoption works with automation OFF, previews without changing facts and preserves the manual revision', async () => {
  const f = await setup();
  try {
    const saved = await f.entries.saveEntry(
      f.context,
      {
        reference: { ...f.values, timezone: 'UTC', offset: '+00:00' },
        temperatureF: 20,
        reason: 'Original manual snapshot',
      },
      0,
      1,
      'manual-original',
    );
    const original = await f.entries.getEntry(f.context, saved.entryId);
    const read = await f.provider.begin(f.context, 30, { entryId: saved.entryId, version: 1 });
    const impact = await f.provider.preflight(f.context, f.input, read, 1, async () => {});
    assert.equal(impact.temperatureF, 20.5);
    assert.equal(impact.scoringTemperatureF, 21);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    const adopted = await f.provider.accept(f.context, f.input, read, 1, async () => {});
    assert.equal(adopted.status, 'saved');
    assert.equal(adopted.entryId, saved.entryId);
    const current = await f.entries.getEntry(f.context, saved.entryId);
    assert.equal(current.version, 2);
    assert.equal(current.updatedBy, f.context.actorUserId);
    assert.equal(current.temperatureSnapshot?.origin, 'f3-nation');
    assert.equal(current.nationReference?.linkOrigin, 'manual');
    const revision = await f.db.collection('entryRevisions').findOne({ version: 2 });
    assert.deepEqual(revision?.before.temperatureSnapshot, original.temperatureSnapshot);
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entrySources').countDocuments(), 1);
    assert.equal(
      (
        await f.provider.accept(
          f.context,
          f.input,
          await f.provider.begin(f.context, 30),
          1,
          async () => {},
        )
      ).status,
      'unchanged',
    );
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 2);
  } finally {
    await f.harness.close();
  }
});
test('manual preflight and commit retain season, tenant, source, stale-read and archive fences', async () => {
  const f = await setup();
  try {
    const read = await f.provider.begin(f.context, 30);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    await assert.rejects(
      f.provider.preflight(f.context, f.input, read, 1, async () => {}),
      /LOCKED/,
    );
    await assert.rejects(
      f.provider.accept(f.context, f.input, read, 1, async () => {}),
      /LOCKED/,
    );
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    await assert.rejects(
      f.provider.accept(f.context, f.input, read, 1, async () => {
        throw new Error('SOURCE_CHANGED');
      }),
      /SOURCE_CHANGED/,
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    const fresh = await f.provider.begin(f.context, 30);
    await assert.rejects(
      f.provider.accept(f.context, f.input, read, 1, async () => {}),
      /STALE_NATION_READ/,
    );
    await assert.rejects(f.provider.accept(f.other, f.input, fresh, 1, async () => {}));
    await assert.rejects(
      f.provider.accept(f.context, f.input, { ...fresh, teamId: 'TTWO' }, 1, async () => {}),
      /STALE_NATION_READ/,
    );
    const created = await f.provider.accept(f.context, f.input, fresh, 1, async () => {});
    await f.db.collection('entries').updateOne({}, { $set: { status: 'archived' } });
    assert.equal(
      (
        await f.provider.accept(
          f.context,
          f.input,
          await f.provider.begin(f.context, 30),
          1,
          async () => {},
        )
      ).status,
      'archived',
    );
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.ok(created.entryId);
  } finally {
    await f.harness.close();
  }
});

test('moving a linked manual entry between seasons fences both the old and new season', async () => {
  const f = await setup();
  try {
    await f.db
      .collection('seasons')
      .updateOne({ seasonId: f.seasonId }, { $set: { endDate: '2026-11-22' } });
    await f.seasons.configureSeason(
      f.context,
      {
        selector: 'second',
        label: 'Second',
        timezone: 'UTC',
        startDate: '2026-11-23',
        endDate: '2026-12-31',
      },
      undefined,
      'december',
      'Second season',
    );
    const original = await f.provider.accept(
      f.context,
      { ...f.input, localDate: '2026-11-22' },
      await f.provider.begin(f.context, 30),
      1,
      async () => {},
    );
    const moved = { ...f.input, localDate: '2026-11-23', observedAt: '2026-11-23T05:30:00Z' };
    const read = await f.provider.begin(f.context, 30);
    await f.db
      .collection('seasons')
      .updateOne({ seasonId: f.seasonId }, { $set: { locked: true } });
    await assert.rejects(
      f.provider.preflight(f.context, moved, read, 1, async () => {}),
      /LOCKED/,
    );
    await assert.rejects(
      f.provider.accept(f.context, moved, read, 1, async () => {}),
      /LOCKED/,
    );
    assert.equal((await f.entries.getEntry(f.context, original.entryId)).version, 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    await f.db
      .collection('seasons')
      .updateOne({ seasonId: f.seasonId }, { $set: { locked: false } });
    await f.provider.accept(f.context, moved, read, 1, async () => {});
    const current = await f.entries.getEntry(f.context, original.entryId);
    assert.equal(current.version, 2);
    assert.notEqual(current.seasonId, f.seasonId);
  } finally {
    await f.harness.close();
  }
});
