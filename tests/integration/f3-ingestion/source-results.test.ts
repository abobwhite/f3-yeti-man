import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSourceResults,
  provisionSourceResultIndexes,
} from '../../../src/modules/entry-capture/source-results.ts';
import {
  createSourceInbox,
  provisionIngestionIndexes,
} from '../../../src/modules/f3-ingestion/inbox.ts';
import { createAutomaticReplyDispatcher } from '../../../src/modules/workspace-foundation/automatic-replies.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('source results use one durable view, suppress stale/OFF sends and quarantine unknown outcomes', async () => {
  const f = await manualDatabase();
  try {
    await provisionSourceResultIndexes(f.db);
    await provisionIngestionIndexes(f.db);
    await f.db
      .collection('installations')
      .updateOne({ _id: 'TONE' }, { $set: { botUserId: 'UYETI' } });
    await f.db
      .collection('regionConfigurations')
      .updateOne(
        {},
        { $set: { automaticBackblastRepliesEnabled: true, trustedF3BotUserId: 'UF3' } },
      );
    const context = await f.contexts.resolveAutomationContext('TONE'),
      inbox = createSourceInbox(f.db, f.client, () => f.now);
    const source = { channelId: 'CAO', messageTs: '1795400000.000001', version: 1 };
    const event = {
      teamId: 'TONE',
      eventId: 'Ev1',
      ...source,
      order: '00001795400000000001',
      deleted: false,
    };
    await inbox.receive(context, event, 1);
    const dispatcher = createAutomaticReplyDispatcher({
      client: f.client,
      configuration: {
        rawConfiguration: (c, s) => f.configuration.readIngestionConfiguration(c, undefined, s),
        assertConfigured: f.configuration.readIngestionConfiguration,
      },
    });
    let posts = 0,
      updates = 0,
      fail = false,
      quiet = false,
      rate = false,
      deferred = 0;
    const results = createSourceResults({
      db: f.db,
      configuration: f.configuration,
      automaticReplies: dispatcher,
      resolve: () => Promise.resolve(context),
      fenceSource: inbox.fenceResult,
      authorize: async () => {},
      entry: async () => ({
        link: 'slack://channel?team=TONE&id=CAO&message=2.1',
        suppressAutomaticSummary: quiet,
      }),
      reserveSlot: async () => 0,
      deferSlot: async () => {
        deferred++;
      },
      slack: async () => ({
        async post() {
          posts++;
          if (rate) throw Object.assign(new Error('RATE_LIMITED'), { retryAfter: 2 });
          if (fail) throw new Error('lost response');
          return '2.1';
        },
        async update() {
          updates++;
        },
      }),
      now: () => f.now,
    });
    await results.queue(context, source, 'WEATHER_REVIEW');
    await results.queue(context, source, 'WEATHER_REVIEW');
    await results.runOnce();
    assert.equal(posts, 1);
    await results.runOnce();
    assert.equal(posts, 1);
    await results.queue(context, source, 'manual-review', crypto.randomUUID());
    await results.runOnce();
    assert.equal(posts, 1);
    assert.equal(updates, 1);
    const stale = { ...source, messageTs: '1795400000.000002' };
    await inbox.receive(context, { ...event, eventId: 'Ev2', messageTs: stale.messageTs }, 1);
    await results.queue(context, stale, 'WEATHER_REVIEW');
    await inbox.receive(
      context,
      { ...event, eventId: 'Ev3', messageTs: stale.messageTs, order: '00001795400000000002' },
      1,
    );
    await results.runOnce();
    assert.equal(posts, 1);
    const uncertain = { ...source, messageTs: '1795400000.000003' };
    await inbox.receive(context, { ...event, eventId: 'Ev4', messageTs: uncertain.messageTs }, 1);
    fail = true;
    await results.queue(context, uncertain, 'WEATHER_REVIEW');
    await results.runOnce();
    assert.equal(posts, 2);
    await results.runOnce();
    assert.equal(posts, 2);
    assert.equal(
      (await f.db.collection('captureSourceResults').findOne({ messageTs: uncertain.messageTs }))
        ?.status,
      'uncertain',
    );
    const throttled = { ...source, messageTs: '1795400000.000004' };
    await inbox.receive(context, { ...event, eventId: 'Ev5', messageTs: throttled.messageTs }, 1);
    fail = false;
    rate = true;
    await results.queue(context, throttled, 'WEATHER_REVIEW');
    await results.runOnce();
    assert.equal(
      (await f.db.collection('captureSourceResults').findOne({ messageTs: throttled.messageTs }))
        ?.status,
      'pending',
    );
    assert.equal(deferred, 1);
    rate = false;
    await f.db
      .collection('captureSourceResults')
      .updateOne({ messageTs: throttled.messageTs }, { $set: { availableAt: new Date(0) } });
    await results.runOnce();
    assert.equal(posts, 4);
    const historical = { ...source, messageTs: '1795400000.000005' };
    const historicalEntry = crypto.randomUUID();
    await inbox.receive(context, { ...event, eventId: 'Ev6', messageTs: historical.messageTs }, 1);
    quiet = true;
    await results.queue(context, historical, 'saved', historicalEntry);
    await results.queue(context, historical, 'WEATHER_REVIEW', historicalEntry);
    assert.equal(
      await f.db
        .collection('captureSourceResults')
        .countDocuments({ messageTs: historical.messageTs }),
      0,
    );
    quiet = false;
    await results.queue(context, historical, 'saved', historicalEntry);
    quiet = true;
    await results.runOnce();
    assert.equal(posts, 4);
    assert.equal(
      (await f.db.collection('captureSourceResults').findOne({ messageTs: historical.messageTs }))
        ?.status,
      'suppressed',
    );
    quiet = false;
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: false } });
    await results.queue(context, source, 'WEATHER_REVIEW');
    await results.runOnce();
    assert.equal(posts, 4);
    assert.equal(
      (await f.db.collection('captureSourceResults').findOne({ messageTs: source.messageTs }))
        ?.status,
      'suppressed',
    );
  } finally {
    await f.harness.close();
  }
});

test('a known late send checkpoints its reference across a newer notice, and uninstall suppresses pending results', async () => {
  const f = await manualDatabase();
  try {
    await provisionSourceResultIndexes(f.db);
    await provisionIngestionIndexes(f.db);
    await f.db
      .collection('installations')
      .updateOne({ _id: 'TONE' }, { $set: { botUserId: 'UYETI' } });
    await f.db
      .collection('regionConfigurations')
      .updateOne(
        {},
        { $set: { automaticBackblastRepliesEnabled: true, trustedF3BotUserId: 'UF3' } },
      );
    const context = await f.contexts.resolveAutomationContext('TONE'),
      inbox = createSourceInbox(f.db, f.client, () => f.now),
      source = { channelId: 'CAO', messageTs: '1795400000.000001', version: 1 };
    await inbox.receive(
      context,
      {
        teamId: 'TONE',
        eventId: 'EvLATE',
        ...source,
        order: '00001795400000000001',
        deleted: false,
      },
      1,
    );
    const dispatcher = createAutomaticReplyDispatcher({
      client: f.client,
      configuration: {
        rawConfiguration: (c, s) => f.configuration.readIngestionConfiguration(c, undefined, s),
        assertConfigured: f.configuration.readIngestionConfiguration,
      },
    });
    let release: () => void = () => {},
      entered: () => void = () => {};
    const started = new Promise<void>((r) => {
        entered = r;
      }),
      pending = new Promise<void>((r) => {
        release = r;
      });
    let posts = 0,
      updates = 0;
    const results = createSourceResults({
      db: f.db,
      configuration: f.configuration,
      automaticReplies: dispatcher,
      resolve: (team) => f.contexts.resolveAutomationContext(team),
      fenceSource: inbox.fenceResult,
      authorize: async () => {},
      entry: async () => ({}),
      reserveSlot: async () => 0,
      deferSlot: async () => {},
      slack: async () => ({
        async post() {
          posts++;
          entered();
          await pending;
          return '2.1';
        },
        async update() {
          updates++;
        },
      }),
      now: () => f.now,
    });
    await results.queue(context, source, 'WEATHER_REVIEW');
    const running = results.runOnce();
    await started;
    await results.queue(context, source, 'SOURCE_REVIEW');
    release();
    await running;
    assert.equal((await f.db.collection('captureSourceResults').findOne({}))?.status, 'pending');
    await results.runOnce();
    assert.equal(posts, 1);
    assert.equal(updates, 1);
    await results.queue(context, source, 'WEATHER_REVIEW');
    await f.db.collection('installations').updateOne({ _id: 'TONE' }, { $set: { active: false } });
    await results.runOnce();
    assert.equal((await f.db.collection('captureSourceResults').findOne({}))?.status, 'suppressed');
    assert.equal(posts, 1);
  } finally {
    await f.harness.close();
  }
});

test('review notices can use a verified F3 Nation App destination outside AO mappings but reject a foreign AO proof', async () => {
  const f = await manualDatabase();
  try {
    await provisionSourceResultIndexes(f.db);
    await provisionIngestionIndexes(f.db);
    await f.db
      .collection('installations')
      .updateOne({ _id: 'TONE' }, { $set: { botUserId: 'UYETI' } });
    await f.db
      .collection('regionConfigurations')
      .updateOne(
        {},
        { $set: { automaticBackblastRepliesEnabled: true, trustedF3BotUserId: 'UF3' } },
      );
    const context = await f.contexts.resolveAutomationContext('TONE'),
      inbox = createSourceInbox(f.db, f.client, () => f.now),
      source = {
        channelId: 'CCENTRAL',
        messageTs: '1795400000.000040',
        version: 1,
        backblastRoute: { regionId: 10, aoId: 20, channelId: 'CCENTRAL' },
      };
    await inbox.receive(
      context,
      {
        ...source,
        teamId: 'TONE',
        eventId: 'EvCENTRAL',
        order: '00001795400000000001',
        deleted: false,
      },
      1,
    );
    const dispatcher = createAutomaticReplyDispatcher({
      client: f.client,
      configuration: {
        rawConfiguration: (c, s) => f.configuration.readIngestionConfiguration(c, undefined, s),
        assertConfigured: f.configuration.readIngestionConfiguration,
      },
    });
    let sent = 0;
    const results = createSourceResults({
      db: f.db,
      configuration: f.configuration,
      automaticReplies: dispatcher,
      resolve: () => Promise.resolve(context),
      fenceSource: inbox.fenceResult,
      authorize: async (_c, channel) => {
        assert.equal(channel, 'CCENTRAL');
      },
      entry: async () => ({}),
      reserveSlot: async () => 0,
      deferSlot: async () => {},
      slack: async () => ({
        async post(channel) {
          assert.equal(channel, 'CCENTRAL');
          sent++;
          return '2.1';
        },
        async update() {
          sent++;
        },
      }),
      now: () => f.now,
    });
    await results.queue(context, source, 'WEATHER_REVIEW');
    await results.runOnce();
    assert.equal(sent, 1);
    await results.queue(
      context,
      { ...source, backblastRoute: { ...source.backblastRoute, aoId: 999 } },
      'SOURCE_REVIEW',
    );
    await results.runOnce();
    assert.equal(sent, 1);
    assert.equal((await f.db.collection('captureSourceResults').findOne({}))?.status, 'suppressed');
  } finally {
    await f.harness.close();
  }
});
