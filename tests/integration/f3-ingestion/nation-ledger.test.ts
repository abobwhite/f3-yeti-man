import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationEntryProvider } from '../../../src/modules/entry-ledger/nation-entries.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

async function setup() {
  const f = await manualDatabase();
  await f.db
    .collection('installations')
    .updateOne({ _id: 'TONE' }, { $set: { botUserId: 'UYETI' } });
  await f.db
    .collection('regionConfigurations')
    .updateOne(
      { teamId: 'TONE' },
      { $set: { automaticBackblastRepliesEnabled: true, trustedF3BotUserId: 'UF3' } },
    );
  const context = await f.contexts.resolveAutomationContext('TONE');
  const provider = createNationEntryProvider({
    db: f.db,
    client: f.client,
    foundation: { ...f.contexts, ...f.configuration },
    now: () => f.now,
  });
  const input = {
    trustedBotUserId: 'UF3',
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
  const save = async (inputOverride = {}, token?: Awaited<ReturnType<typeof provider.begin>>) =>
    provider.accept(
      context,
      { ...input, ...inputOverride },
      token ?? (await provider.begin(context, 30)),
      1,
      async () => {},
    );
  return { ...f, provider, system: context, input, save };
}
test('automatic ledger create/sync is immutable, no-op aware, ordered, audited and tenant/system fenced', async () => {
  const f = await setup();
  try {
    await assert.rejects(() => f.provider.begin(f.context, 30), /SYSTEM_CONTEXT_REQUIRED/);
    const created = await f.save();
    assert.equal(created.status, 'saved');
    const entry = await f.db.collection('entries').findOne({});
    assert.equal(entry?.createdBy, 'UYETI');
    assert.equal(entry?.temperatureF, 21);
    assert.equal(entry?.temperatureSnapshot.temperatureF, 20.5);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal((await f.save({ fetchedAt: new Date() })).status, 'unchanged');
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    const stale = await f.provider.begin(f.system, 30);
    const latest = await f.provider.begin(f.system, 30);
    assert.equal((await f.save({ temperatureF: 32 }, latest)).status, 'saved');
    await assert.rejects(() => f.save({ temperatureF: -10 }, stale), /STALE_NATION_READ/);
    assert.equal((await f.db.collection('entries').findOne({}))?.temperatureF, 32);
    assert.equal((await f.save({ identities: [] })).status, 'saved');
    assert.deepEqual((await f.db.collection('entries').findOne({}))?.paxUserIds, []);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 3);
    await f.db.collection('entries').updateOne({}, { $set: { status: 'archived' } });
    assert.equal((await f.save()).status, 'archived');
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 3);
  } finally {
    await f.harness.close();
  }
});
test('automatic commit rolls back with source fence failure, OFF, locks, config change and manual collisions', async () => {
  const f = await setup();
  try {
    const token = await f.provider.begin(f.system, 30);
    await assert.rejects(
      () =>
        f.provider.accept(f.system, f.input, token, 1, async () => {
          throw new Error('SOURCE_CHANGED');
        }),
      /SOURCE_CHANGED/,
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    await assert.rejects(() => f.save(), /LOCKED/);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: false } });
    await assert.rejects(() => f.save(), /AUTOMATIC_CAPTURE_DISABLED/);
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: true } });
    await f.entries.saveEntry(
      f.context,
      {
        reference: {
          aoId: f.aoId,
          localDate: '2026-11-23',
          localStartTime: '05:30',
          timezone: 'UTC',
          paxUserIds: ['UPAX'],
        },
        temperatureF: 0,
        reason: 'Manual',
      },
      0,
      1,
      'manual',
    );
    assert.equal((await f.save()).status, 'manual-review');
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal((await f.db.collection('entries').findOne({}))?.temperatureF, 0);
  } finally {
    await f.harness.close();
  }
});

test('foreign references retain AO-local context, use competition dates and deduplicate aliases without adopting manual collisions', async () => {
  const f = await setup();
  try {
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { downrangeChannelId: 'CDR' } });
    const input = {
      ...f.input,
      regionId: 88,
      aoId: 99,
      aoName: 'Travel AO',
      timezone: 'America/New_York',
      source: { channelId: 'CDR', messageTs: '1795400000.000010' },
    };
    const read = await f.provider.begin(f.system, 30);
    await assert.rejects(
      () => f.provider.accept(f.system, input, { ...read, teamId: 'TFOREIGN' }, 1, async () => {}),
      /STALE_NATION_READ/,
    );
    const result = await f.provider.accept(f.system, input, read, 1, async () => {});
    assert.equal(result.status, 'saved');
    assert.ok(result.entryId);
    const state = await f.entries.getSummaryState(f.system, result.entryId);
    assert.equal(state.channelId, 'CDR');
    assert.equal(state.aoName, 'Travel AO');
    assert.equal(state.entry.workoutReference.localStartTime, '10:30');
    assert.equal(state.entry.workoutReference.timezone, 'UTC');
    assert.equal(state.entry.nationReference?.localStartTime, '05:30');
    const alias = { ...input, source: { ...input.source, messageTs: '1795400000.000011' } };
    const next = await f.provider.begin(f.system, 30);
    assert.equal(
      (await f.provider.accept(f.system, alias, next, 1, async () => {})).status,
      'unchanged',
    );
    assert.equal(await f.db.collection('entrySources').countDocuments(), 2);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    const reference = await f.provider.begin(f.system, 30);
    assert.equal(
      (
        await f.provider.accept(
          f.system,
          { ...input, localStartTime: '06:00' },
          reference,
          1,
          async () => {},
        )
      ).status,
      'reference-review',
    );
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    const collision = await f.provider.begin(f.system, 31);
    assert.equal(
      (
        await f.provider.accept(
          f.system,
          {
            ...input,
            eventInstanceId: 31,
            source: { ...input.source, messageTs: '1795400000.000012' },
          },
          collision,
          1,
          async () => {},
        )
      ).status,
      'manual-review',
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
  } finally {
    await f.harness.close();
  }
});

test('centralized local capture requires a matching F3 Nation App route and retains the actual AO and canonical provenance', async () => {
  const f = await setup();
  try {
    const source = { channelId: 'CCENTRAL', messageTs: '1795400000.000030' },
      route = { regionId: 10, aoId: 20, channelId: 'CCENTRAL' };
    for (const bad of [
      undefined,
      { ...route, regionId: 99 },
      { ...route, aoId: 21 },
      { ...route, channelId: 'COTHER' },
    ]) {
      const read = await f.provider.begin(f.system, 30);
      await assert.rejects(
        () =>
          f.provider.accept(
            f.system,
            { ...f.input, source, ...(bad ? { backblastRoute: bad } : {}) },
            read,
            1,
            async () => {},
          ),
        /SOURCE_CONFIGURATION_CHANGED/,
      );
    }
    const read = await f.provider.begin(f.system, 30);
    const created = await f.provider.accept(
      f.system,
      { ...f.input, source, backblastRoute: route },
      read,
      1,
      async () => {},
    );
    assert.equal(created.status, 'saved');
    assert.ok(created.entryId);
    const state = await f.entries.getSummaryState(f.system, created.entryId);
    assert.equal(state.channelId, 'CCENTRAL');
    assert.equal(state.entry.workoutReference.aoId, f.aoId);
    assert.deepEqual(state.entry.nationReference?.backblastRoute, route);
    const alias = { channelId: 'CSECOND', messageTs: '1795400000.000031' };
    const next = await f.provider.begin(f.system, 30);
    assert.equal(
      (
        await f.provider.accept(
          f.system,
          { ...f.input, source: alias, backblastRoute: { ...route, channelId: 'CSECOND' } },
          next,
          1,
          async () => {},
        )
      ).status,
      'unchanged',
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(await f.db.collection('entrySources').countDocuments(), 2);
    assert.deepEqual(
      (await f.db.collection('entries').findOne({}))?.nationReference.backblastRoute,
      route,
    );
  } finally {
    await f.harness.close();
  }
});
