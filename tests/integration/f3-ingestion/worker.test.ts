import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationCapture } from '../../../src/modules/entry-capture/nation-capture.ts';
import { createNationEntryProvider } from '../../../src/modules/entry-ledger/nation-entries.ts';
import { createAutomaticIngestion } from '../../../src/modules/f3-ingestion/automatic-capture.ts';
import {
  createSourceInbox,
  provisionIngestionIndexes,
} from '../../../src/modules/f3-ingestion/inbox.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('worker authenticates canonical bot/channel before parsing, reviews missing weather, and preserves facts on source/API/lock/OFF changes', async () => {
  const f = await manualDatabase();
  try {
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
    let bot = 'BSPOOF',
      temperature: number | undefined,
      apiFailure = false,
      shared = false;
    const ts = '1795400000.000001',
      notices: string[] = [];
    const api = {
      async get(path: string) {
        if (apiFailure) throw new Error('private upstream credentials and body');
        if (path.startsWith('/v1/slack/user/')) return { userId: 1 };
        if (path.includes('/attendance/'))
          return {
            attendance: [
              {
                userId: 1,
                eventInstanceId: 30,
                isPlanned: false,
                user: { id: 1, f3Name: 'Ignored' },
                attendanceTypes: [{ type: 'Q' }],
              },
            ],
          };
        return {
          id: 30,
          orgId: 20,
          startDate: '2026-11-23',
          startTime: '0530',
          isActive: true,
          isPrivate: false,
          backblastTs: Number(ts),
          org: { id: 20, parentId: 10 },
          paxCount: 1,
          fngCount: 0,
          slackChannels: { backblast: { channelId: 'CAO' } },
          meta:
            temperature === undefined
              ? {}
              : {
                  weather: {
                    status: 'captured',
                    source: 'nws',
                    temperature_f: temperature,
                    observed_at: '2026-11-23T05:30:00Z',
                  },
                },
        };
      },
    };
    const inbox = createSourceInbox(f.db, f.client, () => f.now),
      ledger = createNationEntryProvider({
        db: f.db,
        client: f.client,
        foundation: { ...f.contexts, ...f.configuration },
        now: () => f.now,
      });
    const worker = createAutomaticIngestion({
      appId: 'AAPP',
      contexts: f.contexts,
      configuration: f.configuration,
      inbox,
      capture: createNationCapture(ledger),
      api,
      directory: f.directory,
      now: () => f.now,
      result: async (_c, _r, code) => {
        notices.push(code);
      },
      slack: async () => ({
        ...f.slack,
        users: {
          async info({ user }) {
            return user === 'UF3'
              ? {
                  ok: true,
                  user: {
                    id: user,
                    team_id: 'TONE',
                    is_bot: true,
                    deleted: false,
                    profile: { bot_id: 'BF3' },
                  },
                }
              : f.slack.users.info({ user });
          },
          async list() {
            return {
              ok: true,
              members: [{ id: 'UPAX', team_id: 'TONE', deleted: false, is_bot: false }],
              response_metadata: { next_cursor: '' },
            };
          },
        },
        conversations: {
          ...f.slack.conversations,
          async info(args) {
            const response = await f.slack.conversations.info(args);
            if (response.channel) response.channel.is_shared = shared;
            return response;
          },
        },
        async message() {
          return {
            ts,
            user: 'UF3',
            bot_id: bot,
            metadata: {
              event_type: 'backblast',
              event_payload: { event_instance_id: 30, date: '2026-11-23' },
            },
          };
        },
      }),
    });
    const event = {
      type: 'event_callback',
      api_app_id: 'AAPP',
      team_id: 'TONE',
      event_id: 'Ev1',
      event: { type: 'message', channel: 'CAO', ts, event_ts: ts, user: 'UF3', bot_id: 'BF3' },
    };
    await worker.receive({
      ...event,
      event_id: 'EvHUMAN',
      event: { ...event.event, user: 'UHUMAN' },
    });
    assert.equal(await f.db.collection('eventInbox').countDocuments(), 0);
    await worker.receive({ ...event, team_id: 'TUNKNOWN' });
    assert.equal(await f.db.collection('eventInbox').countDocuments(), 0);
    await worker.receive(event);
    await worker.runOnce();
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.code, 'UNTRUSTED_SOURCE');
    assert.equal(notices.length, 0);
    bot = 'BF3';
    await worker.receive({
      ...event,
      event_id: 'EvUNRELATED',
      event: { ...event.event, channel: 'CUNRELATED' },
    });
    await worker.runOnce();
    assert.equal(
      (await f.db.collection('f3Sources').findOne({ channelId: 'CUNRELATED' }))?.status,
      'ignored',
    );
    assert.equal(await f.db.collection('entries').countDocuments(), 0);

    await worker.receive({
      ...event,
      event_id: 'Ev2',
      event: { ...event.event, event_ts: '1795400001.000001' },
    });
    shared = true;
    await worker.runOnce();
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    assert.equal(notices.length, 0);
    shared = false;
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal(notices.at(-1), 'WEATHER_REVIEW');
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: false } });
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.status, 'ignored');
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: true } });
    await worker.runOnce();
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await worker.receive({
      ...event,
      event_id: 'Ev3',
      event: { ...event.event, event_ts: '1795400002.000001' },
    });
    temperature = 20.5;
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    apiFailure = true;
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.doesNotMatch(
      JSON.stringify(await f.db.collection('f3Sources').findOne({})),
      /private upstream/,
    );
    apiFailure = false;
    temperature = -10;
    await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal((await f.db.collection('entries').findOne({}))?.temperatureF, 21);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: false } });
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    await worker.receive({ ...event, event_id: 'EvOFF' });
    assert.equal(await f.db.collection('eventInbox').countDocuments(), 4);
    await f.db
      .collection('regionConfigurations')
      .updateOne({}, { $set: { automaticBackblastRepliesEnabled: true } });
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal((await f.db.collection('entries').findOne({}))?.temperatureF, -10);
    await f.db.collection('installations').updateOne({ _id: 'TONE' }, { $set: { active: false } });
    await f.db.collection('f3Sources').updateOne({}, { $set: { nextAt: new Date(0) } });
    await worker.runOnce();
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.status, 'ignored');
  } finally {
    await f.harness.close();
  }
});
