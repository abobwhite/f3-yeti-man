import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMessageViews,
  provisionMessageViewIndexes,
} from '../../../src/modules/entry-capture/message-views.ts';
import { createSummaryDelivery } from '../../../src/modules/entry-capture/summary-delivery.ts';
import { createEntryProvider } from '../../../src/modules/entry-ledger/entries.ts';
import { provisionEntryIndexes } from '../../../src/modules/entry-ledger/indexes.ts';
import { provisionSeasonIndexes } from '../../../src/modules/entry-ledger/season-repository.ts';
import { createSeasonProvider } from '../../../src/modules/entry-ledger/seasons.ts';
import { createSummaryOutbox } from '../../../src/modules/entry-ledger/summary-outbox.ts';
import type { ChannelClient } from '../../../src/modules/workspace-foundation/channels.ts';
import {
  createConfigurationProvider,
  provisionConfigurationIndexes,
} from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { fixtureDirectory } from '../../fixtures/f3-directory.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';
import { openIntegrationDatabase } from '../database-harness.ts';

async function setup() {
  const harness = await openIntegrationDatabase();
  const { db, client } = harness.connection;
  await provisionEntryIndexes(db);
  await provisionSeasonIndexes(db);
  await provisionConfigurationIndexes(db);
  await provisionMessageViewIndexes(db);
  const slack: ChannelClient = {
    users: {
      async info({ user }) {
        return { ok: true, user: { id: user, team_id: 'TONE', deleted: false } };
      },
    },
    conversations: {
      async info({ channel }) {
        return {
          ok: true,
          channel: {
            id: channel,
            name: 'ao-test',
            context_team_id: 'TONE',
            is_channel: true,
            is_private: false,
            is_ext_shared: false,
            is_pending_ext_shared: false,
            is_shared: false,
            is_member: true,
          },
        };
      },
      async members() {
        return { ok: true, members: ['UADMIN'] };
      },
    },
  };
  await db.collection('installations').insertOne({
    _id: 'TONE',
    teamId: 'TONE',
    appId: 'AAPP',
    installerUserId: 'UADMIN',
    active: true,
    botToken: {},
  });
  const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
  const context = await contexts.resolveWorkspaceContext({
    teamId: 'TONE',
    actorUserId: 'UADMIN',
    appId: 'AAPP',
  });
  const upstream = {
    ...manualFixture().config,
    regionName: 'Test',
    aos: [{ ...manualFixture().config.aos[0], name: 'Test AO', channelId: 'CAO' }],
  };
  const config = createConfigurationProvider(
    db,
    contexts,
    () => new Date(),
    fixtureDirectory(upstream),
  );
  const seasons = createSeasonProvider(db, contexts);
  config.registerSetupCheck(seasons.rawSeasonReadiness);
  const suggested = { ...config.getSuggestedSetup(), f3NationRegionId: 10, aos: upstream.aos };
  await config.confirmInitialSetup(
    context,
    {
      ...suggested,
      regionName: 'Test',
      timezone: 'UTC',
      aos: [{ ...suggested.aos[0], name: 'Test AO', channelId: 'CAO' }],
      automaticBackblastRepliesEnabled: false,
    },
    slack,
  );
  const season = await seasons.configureSeason(
    context,
    {
      selector: 'test',
      label: 'Test',
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      timezone: 'UTC',
    },
    undefined,
    'season',
    'Setup',
  );
  const entries = createEntryProvider({
    db,
    client,
    foundation: {
      assertActive: contexts.assertActive,
      fenceActive: contexts.fenceActive,
      assertConfigured: config.assertConfigured,
    },
    slack,
    now: () => new Date('2026-02-01T00:00:00Z'),
  });
  const input = {
    reference: {
      aoId: suggested.aos[0].aoId,
      localDate: '2026-01-10',
      localStartTime: '05:30',
      timezone: 'UTC',
      paxUserIds: ['UPAX'],
    },
    temperatureF: 20,
    reason: 'Manual',
  };
  const receipt = await entries.saveEntry(context, input, 0, 1, 'save');
  const views = createMessageViews(db);
  const outbox = createSummaryOutbox(db);
  const sent: { mode: string; channel: string; text: string; blocks: string }[] = [];
  let fail = false;
  let clock = new Date('2026-02-01T00:00:00Z');
  const delivery = createSummaryDelivery({
    views,
    outbox,
    loadState: entries.getSummaryState,
    now: () => clock,
    async authorizeDestination(_c, channel) {
      assert.equal(channel, 'CAO');
    },
    async deferSlot() {},
    async reserveSlot() {
      return 0;
    },
    async slack() {
      return {
        async post(channel, message) {
          sent.push({
            mode: 'post',
            channel,
            text: message.text,
            blocks: JSON.stringify(message.blocks),
          });
          if (fail) throw new Error('timeout');
          return { channelId: channel, messageTs: '123.456' };
        },
        async update(ref, message) {
          sent.push({
            mode: 'update',
            channel: ref.channelId,
            text: message.text,
            blocks: JSON.stringify(message.blocks),
          });
          if (fail) throw { retryAfter: 1 };
        },
      };
    },
  });
  return {
    harness,
    db,
    context,
    contexts,
    entries,
    input,
    receipt,
    views,
    outbox,
    delivery,
    sent,
    season,
    seasons,
    setFail(value: boolean) {
      fail = value;
    },
    advance() {
      clock = new Date(clock.getTime() + 60_000);
    },
  };
}

test('outbox renders latest committed state after restart without crediting twice', async () => {
  const s = await setup();
  try {
    const edit = await s.entries.saveEntry(
      s.context,
      { ...s.input, entryId: s.receipt.entryId, temperatureF: 0 },
      1,
      1,
      'edit',
    );
    assert.equal((await s.outbox.next())?.actorUserId, 'UADMIN');
    // A staged recalculation result must not become the displayed score.
    await s.db.collection('entryScoreGenerations').insertOne({
      teamId: s.context.teamId,
      regionId: s.context.regionId,
      entryId: edit.entryId,
      factVersion: 2,
      generationId: 'unpublished',
      pointsPerPax: 999,
    });
    await Promise.all([
      s.delivery.deliver(s.context, 'save'),
      s.delivery.deliver(s.context, 'edit'),
    ]);
    s.advance();
    await s.delivery.deliver(s.context, 'edit');
    assert.equal(s.sent.filter((send) => send.mode === 'post').length, 1);
    assert.ok(s.sent.every((send) => send.text.includes('5 points')));
    assert.equal((await s.views.get(s.context, edit.entryId))?.version, 2);
    assert.equal(await s.db.collection('entries').countDocuments({}), 1);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 2);
    assert.equal(await s.db.collection('operationReceipts').countDocuments({}), 2);
    assert.match((await s.delivery.confirmation(s.context, edit.entryId)).text, /View entry/);
    await s.delivery.deliver(s.context, 'save');
    assert.equal(s.sent.filter((send) => send.mode === 'post').length, 1);
    const next = await s.outbox.next();
    assert.equal(next, null);
  } finally {
    await s.harness.close();
  }
});

test('inline updates retry known failures and render locked/archive-compatible current state', async () => {
  const s = await setup();
  try {
    await s.views.registerInline(s.context, s.receipt.entryId, {
      channelId: 'CAO',
      messageTs: '100.200',
    });
    await s.seasons.setSeasonLock(s.context, s.season.seasonId, true, 1, 'lock', 'Final');
    s.setFail(true);
    await s.delivery.deliver(s.context, 'save');
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'idle');
    s.setFail(false);
    s.advance();
    await s.delivery.deliver(s.context, 'save');
    assert.ok(
      s.sent.every((send) => send.mode === 'update' && send.text.includes('Season locked')),
    );
    assert.equal(s.sent.filter((send) => send.mode === 'post').length, 0);
    assert.equal(await s.db.collection('entries').countDocuments({}), 1);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
    await s.db
      .collection('entries')
      .updateOne({ entryId: s.receipt.entryId }, { $set: { status: 'archived' } });
    assert.equal(
      (await s.entries.getSummaryState(s.context, s.receipt.entryId)).entry.status,
      'archived',
    );
    const previous = await s.db.collection('messageOutbox').findOne({ operationKey: 'save' });
    assert.ok(previous);
    const { _id: _ignored, ...refresh } = previous;
    await s.db
      .collection('messageOutbox')
      .insertOne({ ...refresh, operationKey: 'archive-refresh', status: 'pending' });
    await s.delivery.deliver(s.context, 'archive-refresh');
    assert.match(s.sent.at(-1)?.text ?? '', /Archived/);
  } finally {
    await s.harness.close();
  }
});

test('uncertain post outcomes survive restart and tenant mismatches cannot claim jobs or views', async () => {
  const s = await setup();
  try {
    s.setFail(true);
    await s.delivery.deliver(s.context, 'save');
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'uncertain');
    s.advance();
    await s.delivery.deliver(s.context, 'save');
    assert.equal(s.sent.length, 1);
    assert.match(
      (await s.delivery.confirmation(s.context, s.receipt.entryId)).text,
      /Saved; message update pending/,
    );
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const other = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    assert.equal(await s.outbox.claim(other, 'save'), null);
    assert.equal(await s.views.get(other, s.receipt.entryId), null);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('expired local leases recover, while expired remote sends remain uncertain', async () => {
  const s = await setup();
  try {
    const now = new Date();
    const leased = await s.outbox.claim(s.context, 'save', now);
    assert.ok(leased);
    assert.equal(await s.outbox.claim(s.context, 'save', now), null);
    const reclaimed = await s.outbox.claim(s.context, 'save', new Date(now.getTime() + 31_000));
    assert.ok(reclaimed);
    assert.notEqual(reclaimed.leaseId, leased.leaseId);
    assert.equal(reclaimed.attempts, 2);
    const first = await s.views.claim(s.context, s.receipt.entryId, now);
    assert.ok(first);
    const second = await s.views.claim(
      s.context,
      s.receipt.entryId,
      new Date(now.getTime() + 31_000),
    );
    assert.ok(second);
    assert.equal(await s.views.markSending(s.context, first, now), false);
    assert.equal(
      await s.views.markSending(s.context, second, new Date(now.getTime() + 31_000)),
      true,
    );
    assert.equal(
      await s.views.claim(s.context, s.receipt.entryId, new Date(now.getTime() + 62_000)),
      null,
    );
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'uncertain');
    await s.outbox.finish(s.context, { ...reclaimed, attempts: 5 }, 'pending');
    assert.equal(await s.outbox.claim(s.context, 'save', new Date(now.getTime() + 90_000)), null);
  } finally {
    await s.harness.close();
  }
});

test('runtime uses tenant installation credentials and validates the selected public AO before posting', async () => {
  const s = await setup();
  try {
    const [
      { createSummaryRuntime },
      { createOperationRepository },
      { createInstallationStore, BOT_SCOPES },
      { createTokenCipher },
    ] = await Promise.all([
      import('../../../src/modules/entry-capture/summary-runtime.ts'),
      import('../../../src/modules/workspace-foundation/operations.ts'),
      import('../../../src/modules/workspace-foundation/installations.ts'),
      import('../../../src/modules/workspace-foundation/token-crypto.ts'),
    ]);
    const installations = createInstallationStore(
      s.db,
      'AAPP',
      createTokenCipher(
        JSON.stringify({ current: 'v1', keys: { v1: Buffer.alloc(32, 7).toString('base64') } }),
      ),
      async (_token, user) => ({
        ok: true,
        user: { id: user, team_id: 'TONE', deleted: false, is_admin: true },
      }),
    );
    await s.db
      .collection('installations')
      .updateOne({ _id: 'TONE' }, { $set: { schemaVersion: 1, createdAt: new Date() } });
    await installations.storeInstallation({
      team: { id: 'TONE' },
      user: { id: 'UADMIN' },
      bot: { id: 'BBOT', userId: 'UBOT', token: 'xoxb-test-only', scopes: [...BOT_SCOPES] },
      appId: 'AAPP',
      isEnterpriseInstall: false,
      authVersion: 'v2',
    });
    let posted = 0;
    const app = {
      action() {},
      logger: { error() {} },
      client: {
        users: {
          async info(args: { user: string; token: string }) {
            assert.equal(args.token, 'xoxb-test-only');
            return { ok: true, user: { id: args.user, team_id: 'TONE', deleted: false } };
          },
        },
        conversations: {
          async info(args: { channel: string; token: string }) {
            assert.equal(args.token, 'xoxb-test-only');
            assert.equal(args.channel, 'CAO');
            return {
              ok: true,
              channel: {
                id: 'CAO',
                name: 'ao-test',
                context_team_id: 'TONE',
                is_channel: true,
                is_private: false,
                is_ext_shared: false,
                is_pending_ext_shared: false,
                is_shared: false,
                is_member: true,
              },
            };
          },
          async members() {
            return { ok: true, members: ['UADMIN'] };
          },
        },
        chat: {
          async postMessage(args: { channel: string; token: string; text: string }) {
            assert.equal(args.token, 'xoxb-test-only');
            assert.equal(args.channel, 'CAO');
            assert.match(args.text, /2 points/);
            posted++;
            return { ok: true, channel: 'CAO', ts: '123.456' };
          },
        },
      },
    };
    const runtime = createSummaryRuntime({
      db: s.db,
      app: app as never,
      appId: 'AAPP',
      contexts: s.contexts,
      installations,
      operations: createOperationRepository(s.db, s.contexts.assertActive),
      entries: s.entries,
    });
    await runtime.runOnce();
    await runtime.runOnce();
    assert.equal(posted, 1);
    assert.match(
      (await runtime.delivery.confirmation(s.context, s.receipt.entryId)).text,
      /View entry/,
    );
  } finally {
    await s.harness.close();
  }
});

test('revisioned details requests serialize with summary jobs, retain presentation and never mutate credit', async () => {
  const s = await setup();
  try {
    const index = (await s.db.collection('entryMessageViews').listIndexes().toArray()).find(
      (item) => item.name === 'pending_entry_details',
    );
    assert.deepEqual(index?.key, { detailsAvailableAt: 1 });
    assert.deepEqual(index?.partialFilterExpression, { detailsRequested: { $exists: true } });
    await s.delivery.deliver(s.context, 'save');
    const reference = { channelId: 'CAO', messageTs: '123.456' };
    const request = () =>
      s.delivery.requestDetails(s.context, s.receipt.entryId, reference, 0, true);
    const results = await Promise.all([request(), request()]);
    assert.deepEqual(results.sort(), [false, true]);
    assert.equal((await s.views.nextDetails(new Date('2027-01-01')))?.detailsRequested, true);
    await Promise.all([
      s.delivery.refreshDetails(s.context, s.receipt.entryId),
      s.delivery.refreshDetails(s.context, s.receipt.entryId),
    ]);
    let view = await s.views.get(s.context, s.receipt.entryId);
    assert.equal(view?.detailsExpanded, true);
    assert.equal(view?.detailsRequested, undefined);
    assert.match(s.sent.at(-1)?.blocks ?? '', /Created by/);
    assert.equal(await request(), false);
    await assert.rejects(
      s.delivery
        .requestDetails(
          s.context,
          s.receipt.entryId,
          { ...reference, messageTs: '999.999' },
          1,
          false,
        )
        .then((accepted) => {
          if (!accepted) throw new Error('Wrong message');
        }),
    );
    const changed = await s.entries.saveEntry(
      s.context,
      { ...s.input, entryId: s.receipt.entryId, temperatureF: 0 },
      1,
      1,
      'change',
    );
    assert.equal(
      await s.delivery.requestDetails(s.context, changed.entryId, reference, 1, true),
      true,
    );
    await Promise.all([
      s.delivery.deliver(s.context, 'change'),
      s.delivery.refreshDetails(s.context, changed.entryId),
    ]);
    await s.delivery.refreshDetails(s.context, changed.entryId);
    await s.delivery.deliver(s.context, 'change');
    assert.equal((await s.views.get(s.context, changed.entryId))?.detailsExpanded, true);
    assert.match(s.sent.at(-1)?.text ?? '', /5 points/);
    await s.seasons.setSeasonLock(s.context, s.season.seasonId, true, 1, 'lock-details', 'Final');
    assert.equal(
      await s.delivery.requestDetails(s.context, changed.entryId, reference, 2, false),
      true,
    );
    s.setFail(true);
    await s.delivery.refreshDetails(s.context, changed.entryId);
    assert.equal((await s.views.get(s.context, changed.entryId))?.detailsRequested, false);
    s.setFail(false);
    await s.delivery.refreshDetails(s.context, changed.entryId);
    view = await s.views.get(s.context, changed.entryId);
    assert.equal(view?.detailsExpanded, false);
    assert.equal(view?.detailsRequested, undefined);
    assert.match(s.sent.at(-1)?.text ?? '', /Season locked/);
    assert.doesNotMatch(s.sent.at(-1)?.blocks ?? '', /Created by|yeti_entry_modify/);
    assert.equal(s.sent.filter((message) => message.mode === 'post').length, 1);
    assert.equal(await s.db.collection('entries').countDocuments({}), 1);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 2);
    assert.equal(await s.db.collection('operationReceipts').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});

for (const relocation of [false, true]) {
  test(`late confirmed details updates quarantine takeover and retry latest state${relocation ? ' after relocation' : ''}`, async () => {
    const s = await setup();
    try {
      await s.delivery.deliver(s.context, 'save');
      const reference = { channelId: 'CAO', messageTs: '123.456' };
      let clock = new Date('2026-02-01');
      let destination = 'CAO';
      let announceStarted: () => void = () => {};
      let completeRemote: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        announceStarted = resolve;
      });
      const held = new Promise<void>((resolve) => {
        completeRemote = resolve;
      });
      let first = true;
      let sends = 0;
      const physical = new Map<string, string>();
      const authorized: string[] = [];
      const delivery = createSummaryDelivery({
        views: s.views,
        outbox: s.outbox,
        now: () => clock,
        async loadState(context, entryId) {
          return { ...(await s.entries.getSummaryState(context, entryId)), channelId: destination };
        },
        async authorizeDestination(_context, channel, purpose) {
          authorized.push(`${channel}:${purpose}`);
        },
        async reserveSlot() {
          return 0;
        },
        async deferSlot() {},
        async slack() {
          return {
            async post(channelId, message) {
              sends++;
              physical.set(channelId, message.text);
              return { channelId, messageTs: '456.789' };
            },
            async update(ref, message) {
              sends++;
              if (first) {
                first = false;
                announceStarted();
                await held;
              }
              physical.set(ref.channelId, message.text);
            },
          };
        },
      });
      await delivery.requestDetails(s.context, s.receipt.entryId, reference, 0, true);
      const late = delivery.refreshDetails(s.context, s.receipt.entryId);
      await started;
      const other = await s.contexts.resolveWorkspaceContext({
        teamId: 'TONE',
        actorUserId: 'UOTHER',
        appId: 'AAPP',
      });
      assert.equal(
        await delivery.requestDetails(other, s.receipt.entryId, reference, 1, false),
        true,
      );
      clock = new Date(clock.getTime() + 31_000);
      await s.entries.saveEntry(
        s.context,
        { ...s.input, entryId: s.receipt.entryId, temperatureF: 0 },
        1,
        1,
        'latest',
      );
      if (relocation) destination = 'CNEW';
      // An expired remote send is quarantined, never reclaimed for a competing remote write.
      await delivery.refreshDetails(s.context, s.receipt.entryId);
      for (let attempt = 0; attempt < 7; attempt++) {
        await delivery.deliver(s.context, 'latest');
        clock = new Date(clock.getTime() + 1100);
      }
      const blocked = await s.db.collection('messageOutbox').findOne({ operationKey: 'latest' });
      assert.equal(blocked?.status, 'pending');
      assert.equal(blocked?.attempts, 0);
      assert.equal(sends, 1);
      assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'uncertain');
      completeRemote();
      await late;
      const pending = await s.views.get(s.context, s.receipt.entryId);
      assert.equal(pending?.status, 'idle');
      assert.equal(pending?.detailsRequested, false);
      assert.equal(pending?.detailsActorUserId, 'UOTHER');
      await delivery.deliver(s.context, 'latest');
      await delivery.refreshDetails(s.context, s.receipt.entryId);
      assert.match(physical.get(destination) ?? '', /5 points/);
      assert.equal((await s.views.get(s.context, s.receipt.entryId))?.detailsExpanded, false);
      if (relocation) {
        assert.match(physical.get('CAO') ?? '', /Entry moved.*CNEW/);
        assert.ok(authorized.includes('CAO:previous'));
      }
      assert.equal(await s.db.collection('entries').countDocuments({}), 1);
      assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 2);
    } finally {
      await s.harness.close();
    }
  });
}

test('unknown details update failures remain quarantined with pending intent instead of allowing stale takeover', async () => {
  const s = await setup();
  try {
    await s.delivery.deliver(s.context, 'save');
    await s.delivery.requestDetails(
      s.context,
      s.receipt.entryId,
      { channelId: 'CAO', messageTs: '123.456' },
      0,
      true,
    );
    const delivery = createSummaryDelivery({
      views: s.views,
      outbox: s.outbox,
      loadState: s.entries.getSummaryState,
      async authorizeDestination() {},
      async reserveSlot() {
        return 0;
      },
      async deferSlot() {},
      async slack() {
        return {
          async post() {
            throw new Error('unexpected post');
          },
          async update() {
            throw new Error('remote outcome unknown');
          },
        };
      },
    });
    await delivery.refreshDetails(s.context, s.receipt.entryId);
    const view = await s.views.get(s.context, s.receipt.entryId);
    assert.equal(view?.status, 'uncertain');
    assert.equal(view?.detailsRequested, true);
    assert.equal(await s.views.claim(s.context, s.receipt.entryId, new Date('2027-01-01')), null);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('quarantine between checkpoint and finish retains pending details and unattempted outbox deferral is replay-safe', async () => {
  const s = await setup();
  try {
    await s.delivery.deliver(s.context, 'save');
    await s.delivery.requestDetails(
      s.context,
      s.receipt.entryId,
      { channelId: 'CAO', messageTs: '123.456' },
      0,
      true,
    );
    const now = new Date('2026-02-01');
    const view = await s.views.claim(s.context, s.receipt.entryId, now);
    assert.ok(view?.canonical);
    await s.views.markSending(s.context, view, now);
    await s.views.checkpoint(s.context, view, view.canonical, [], 1);
    assert.equal(
      await s.views.claim(s.context, s.receipt.entryId, new Date(now.getTime() + 31_000)),
      null,
    );
    await assert.rejects(s.views.finishDetails(s.context, view, true), /LEASE_LOST/);
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.detailsRequested, true);
    await s.entries.saveEntry(
      s.context,
      { ...s.input, entryId: s.receipt.entryId, temperatureF: 0 },
      1,
      1,
      'unsent',
    );
    const job = await s.outbox.claim(s.context, 'unsent', now);
    assert.ok(job);
    await s.outbox.deferUnattempted(s.context, job, now, 1000);
    await s.outbox.deferUnattempted(s.context, job, now, 1000);
    const deferred = await s.db.collection('messageOutbox').findOne({ operationKey: 'unsent' });
    assert.equal(deferred?.attempts, 0);
    assert.equal(deferred?.status, 'pending');
    const newer = await s.outbox.claim(s.context, 'unsent', new Date(now.getTime() + 31_000));
    assert.ok(newer);
    assert.notEqual(newer.leaseId, job.leaseId);
    await s.outbox.deferUnattempted(s.context, job, now, 1000);
    const protectedLease = await s.db
      .collection('messageOutbox')
      .findOne({ operationKey: 'unsent' });
    assert.equal(protectedLease?.leaseId, newer.leaseId);
    assert.equal(protectedLease?.attempts, 1);
    assert.equal(protectedLease?.status, 'leased');
  } finally {
    await s.harness.close();
  }
});

test('automatic runtime defers a pre-send Mongo conflict but quarantines an uncertain initiated send', async () => {
  const s = await setup();
  try {
    const { MongoServerError } = await import('mongodb');
    const { createSummaryRuntime } = await import(
      '../../../src/modules/entry-capture/summary-runtime.ts'
    );
    const { createOperationRepository } = await import(
      '../../../src/modules/workspace-foundation/operations.ts'
    );
    await s.db.collection('installations').updateOne({}, { $set: { botUserId: 'UBOT' } });
    const context = await s.contexts.resolveAutomationContext('TONE');
    let mode = 'before',
      posts = 0;
    const web = {
      users: {
        async info({ user }) {
          return { ok: true, user: { id: user, team_id: 'TONE', deleted: false } };
        },
      },
      conversations: {
        async info({ channel }) {
          return {
            ok: true,
            channel: {
              id: channel,
              name: 'ao-test',
              context_team_id: 'TONE',
              is_channel: true,
              is_private: false,
              is_ext_shared: false,
              is_pending_ext_shared: false,
              is_shared: false,
              is_member: true,
            },
          };
        },
      },
      chat: {
        async postMessage() {
          posts++;
          return { ok: true, channel: 'CAO', ts: '123.456' };
        },
      },
    };
    const runtime = createSummaryRuntime({
      db: s.db,
      app: { action() {}, client: web, logger: { info() {}, error() {} } } as never,
      appId: 'AAPP',
      contexts: s.contexts,
      installations: {
        async fetchInstallation() {
          return { bot: { token: 'synthetic-token' } };
        },
      } as never,
      operations: {
        ...createOperationRepository(s.db, s.contexts.assertActive),
        async reserveDeliverySlot() {
          return 0;
        },
      },
      entries: s.entries,
      configuration: {
        async readIngestionConfiguration() {
          if (mode === 'before')
            throw new MongoServerError({ message: 'synthetic conflict before send', code: 112 });
          return await s.db.collection('regionConfigurations').findOne({ teamId: 'TONE' });
        },
      } as never,
      automaticReplies: {
        async dispatch(_c, _revision, send) {
          await send();
          if (mode === 'after') throw new Error('AUTOMATIC_REPLY_OUTCOME_UNCERTAIN');
          assert.fail('expected uncertain send');
        },
      } as never,
    });
    await runtime.delivery.deliver(context, 'save');
    let job = await s.db.collection('messageOutbox').findOne({ operationKey: 'save' });
    assert.equal(posts, 0);
    assert.equal(job?.status, 'pending');
    assert.equal(job?.attempts, 0);
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'idle');
    mode = 'after';
    await runtime.delivery.deliver(context, 'save');
    job = await s.db.collection('messageOutbox').findOne({ operationKey: 'save' });
    assert.equal(posts, 1);
    assert.equal(job?.status, 'uncertain');
    assert.equal((await s.views.get(s.context, s.receipt.entryId))?.status, 'uncertain');
    await runtime.delivery.deliver(context, 'save');
    assert.equal(posts, 1);
  } finally {
    await s.harness.close();
  }
});
