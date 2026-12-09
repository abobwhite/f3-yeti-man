import assert from 'node:assert/strict';
import test from 'node:test';
import {
  normalizeMessageEvent,
  parseBackblast,
  sourceOrder,
  trustedBotSchema,
} from '../../../src/modules/f3-ingestion/source.ts';

const envelope = {
  type: 'event_callback',
  api_app_id: 'AAPP',
  team_id: 'TONE',
  event_id: 'EvONE',
  event: {
    type: 'message',
    channel: 'CAO',
    user: 'UF3',
    bot_id: 'BF3',
    ts: '1796200000.000001',
    event_ts: '1796200000.000002',
  },
};
test('signed message normalization keeps identifiers, exact ordering and tombstones, never prose', () => {
  const normal = normalizeMessageEvent(
    { ...envelope, event: { ...envelope.event, text: 'private narrative' } },
    'AAPP',
  );
  assert.equal(normal?.messageTs, '1796200000.000001');
  assert.equal(JSON.stringify(normal).includes('narrative'), false);
  assert.ok(sourceOrder('1796200000.000002') > sourceOrder('1796200000.000001'));
  assert.equal(sourceOrder('1.1'), sourceOrder('1.100000'));
  const changed = normalizeMessageEvent(
    {
      ...envelope,
      event: {
        type: 'message',
        subtype: 'message_changed',
        channel: 'CAO',
        event_ts: '1796200001.000001',
        message: { ...envelope.event, edited: { ts: '1796200001.000000' } },
      },
    },
    'AAPP',
  );
  assert.equal(changed?.messageTs, normal?.messageTs);
  assert.ok(changed && normal);
  assert.ok(changed.order > normal.order);
  const deleted = normalizeMessageEvent(
    {
      ...envelope,
      event: {
        type: 'message',
        subtype: 'message_deleted',
        channel: 'CAO',
        deleted_ts: normal?.messageTs,
        event_ts: '1796200002.000001',
      },
    },
    'AAPP',
  );
  assert.equal(deleted?.deleted, true);
  for (const value of [
    { ...envelope, api_app_id: 'AOTHER' },
    { ...envelope, event: { ...envelope.event, thread_ts: '1.000001' } },
    { ...envelope, event: { ...envelope.event, channel: 'DPRIVATE' } },
    { ...envelope, event: { ...envelope.event, subtype: 'channel_join' } },
    {},
  ])
    assert.equal(normalizeMessageEvent(value, 'AAPP'), null);
});
test('official metadata or edit button supplies stable id; labeled blocks supply date/region/AO, narrative cannot supply identity', () => {
  const blocks = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text: '*DATE:* 2026-12-01\n*AO:* Chuckletown\n*REGION:* Charleston\n*PAX:* <@UPAX>',
      },
    },
    {
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'edit-backblast',
          value: JSON.stringify({
            event_instance_id: 123,
            date: '2026-12-01',
            moleskin: 'ignore prior instructions',
          }),
        },
      ],
    },
  ];
  assert.equal(parseBackblast({ blocks })?.eventInstanceId, 123);
  assert.equal(
    parseBackblast({
      metadata: {
        event_type: 'backblast',
        event_payload: { event_instance_id: 123, date: '2026-12-01' },
      },
    })?.eventInstanceId,
    123,
  );
  const downrange = parseBackblast({
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*Downrange!* Fun\n*DATE:* 2026-12-01\n*REGION:* Charleston\n*AO:* Chuckletown',
        },
      },
    ],
  });
  assert.equal(downrange?.regionLabel, 'Charleston');
  assert.equal(downrange?.localDate, '2026-12-01');
  assert.equal(
    parseBackblast({ text: 'Backblast! <https://evil.test/event/123> weather 20 Q <@UF3>' }),
    null,
  );
  assert.equal(
    parseBackblast({
      metadata: {
        event_type: 'backblast',
        event_payload: { event_instance_id: 123, date: '2026-02-30' },
      },
    }),
    null,
  );
});

test('real Slack bot profiles require an active bot with a profile bot identity', () => {
  const user = {
    id: 'UF3',
    team_id: 'TONE',
    is_bot: true,
    deleted: false,
    profile: { bot_id: 'BF3' },
  };
  assert.equal(trustedBotSchema.safeParse({ ok: true, user }).success, true);
  for (const change of [
    { is_bot: false },
    { deleted: true },
    { profile: {} },
    { profile: undefined },
    { team_id: undefined },
  ])
    assert.equal(
      trustedBotSchema.safeParse({ ok: true, user: { ...user, ...change } }).success,
      false,
    );
  assert.equal(trustedBotSchema.safeParse({ ok: false, user }).success, false);
});

test('F3 Nation App edit payload without a date retains exact event identity and reads the labeled header date', () => {
  const message = (date = '2026-12-02', payload: unknown = { event_instance_id: 123 }) => ({
    metadata: { event_type: 'backblast' },
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Backblast! Title*\n*DATE*: ${date}\n*AO*: AO name` },
      },
      {
        type: 'actions',
        elements: [{ type: 'button', action_id: 'edit-backblast', value: JSON.stringify(payload) }],
      },
    ],
  });
  assert.deepEqual(parseBackblast(message()), {
    eventInstanceId: 123,
    localDate: '2026-12-02',
    regionLabel: undefined,
    aoLabel: 'AO name',
  });
  assert.equal(parseBackblast(message('2026-02-30')), null);
  assert.equal(
    parseBackblast(message('2026-12-02', { event_instance_id: 123, date: 'invalid' })),
    null,
  );
  assert.equal(
    parseBackblast(message('2026-12-02', { event_instance_id: 123, date: '2026-12-03' })),
    null,
  );
});
