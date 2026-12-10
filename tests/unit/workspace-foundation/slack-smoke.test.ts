import assert from 'node:assert/strict';
import test from 'node:test';
import {
  history,
  preflight,
  publicSnapshot,
  slackReader,
  smokeCases,
  smokeConfig,
  smokeEvidence,
  smokeExitCode,
  summaries,
  verifySummary,
} from '../../../scripts/slack-smoke-support.mjs';

const env = () => ({
  SLACK_SMOKE_ISOLATED: 'sandbox',
  SLACK_SMOKE_ALLOW_WRITES: 'sandbox',
  SLACK_SMOKE_TEAM_ID: 'TTEST',
  SLACK_SMOKE_WORKSPACE_URL: 'https://sandbox-test.slack.com',
  SLACK_SMOKE_APP_ID: 'ATEST',
  SLACK_SMOKE_BOT_TOKEN: 'xoxb-sensitive-fixture',
  SLACK_SMOKE_AO_CHANNEL_ID: 'CAO',
  SLACK_SMOKE_NON_AO_CHANNEL_ID: 'COTHER',
  SLACK_SMOKE_ACTOR_A: 'UALPHA',
  SLACK_SMOKE_ACTOR_B: 'UBETA',
  SLACK_SMOKE_BASE_URL: 'https://yeti-test.example.net',
  SLACK_SMOKE_DATE: '2026-11-28',
  SLACK_SMOKE_TIME: '05:30',
  SLACK_SMOKE_TIMEZONE: 'UTC',
});
const now = new Date('2026-11-29T12:00:00Z');
const config = () => smokeConfig(['--workspace', 'sandbox'], env(), now);

test('live smoke requires explicit isolated target and write consent, rejects production/CI and unsafe URLs', () => {
  assert.equal(config().secondaryTime, '05:31');
  for (const args of [[], ['--workspace', 'production'], ['--workspace', 'sandbox', '--force']])
    assert.throws(() => smokeConfig(args, env(), now), /SMOKE_ARGUMENTS/);
  for (const change of [
    { SLACK_SMOKE_ISOLATED: '' },
    { SLACK_SMOKE_ALLOW_WRITES: '' },
    { NODE_ENV: 'production' },
    { CI: 'true' },
    { SLACK_SMOKE_TEAM_ID: 'EORG' },
    { SLACK_SMOKE_NON_AO_CHANNEL_ID: 'CAO' },
    { SLACK_SMOKE_ACTOR_B: 'UALPHA' },
    { SLACK_SMOKE_BASE_URL: 'http://localhost:3000' },
    { SLACK_SMOKE_BASE_URL: 'https://user:secret@host.test' },
    { SLACK_SMOKE_BASE_URL: 'https://sandbox-test.slack.com' },
    { SLACK_SMOKE_BASE_URL: 'https://example.com' },
    { SLACK_SMOKE_DATE: '2026-11-30' },
    { SLACK_SMOKE_DATE: '2026-02-30' },
    { SLACK_SMOKE_TIME: '24:00' },
  ])
    assert.throws(() => smokeConfig(['--workspace', 'sandbox'], { ...env(), ...change }, now));
  assert.equal(
    smokeConfig(['--workspace', 'sandbox'], { ...env(), SLACK_SMOKE_TIME: '23:59' }, now)
      .secondaryTime,
    '00:00',
  );
});
test('evidence contains only whitelisted case outcomes, never credentials, roster, endpoint or target IDs', () => {
  const result = smokeEvidence({
    runId: crypto.randomUUID(),
    startedAt: now.toISOString(),
    results: {
      preflight: 'passed',
      setup: 'passed',
      token: env().SLACK_SMOKE_BOT_TOKEN,
      roster: ['UALPHA'],
    },
    secret: 'sensitive',
  });
  const text = JSON.stringify(result);
  for (const value of ['sensitive', 'UALPHA', 'TTEST', 'roster', 'https://'])
    assert.equal(text.includes(value), false);
  assert.equal(result.status, 'incomplete');
  assert.throws(() => smokeEvidence({ runId: 'bad', startedAt: 'bad', results: {} }));
});
test('Slack reader permits only fixed read methods, uses auth header and sanitizes transport/API/schema failures', async () => {
  const calls: unknown[] = [];
  const api = slackReader(config(), async (url, options) => {
    calls.push([url, options]);
    return new Response(JSON.stringify({ ok: true }));
  });
  await api('auth.test');
  assert.equal((calls[0] as [string, RequestInit])[0], 'https://slack.com/api/auth.test');
  assert.equal(
    ((calls[0] as [string, RequestInit])[1].headers as Record<string, string>).Authorization,
    'Bearer xoxb-sensitive-fixture',
  );
  await assert.rejects(api('chat.postMessage'), /READ_METHOD_REQUIRED/);
  for (const response of [
    new Response('bad'),
    new Response(JSON.stringify({ ok: false, error: 'xoxb-sensitive-fixture' })),
    new Response('', { status: 429 }),
  ]) {
    const reader = slackReader(config(), async () => response);
    await assert.rejects(reader('auth.test'), (error) => !String(error).includes('sensitive'));
  }
  await assert.rejects(
    slackReader(config(), async () => {
      throw new Error('xoxb-sensitive-fixture');
    })('auth.test'),
    /SLACK_TRANSPORT_FAILED/,
  );
});
function response(method: string, args: Record<string, string> = {}) {
  if (method === 'auth.test')
    return {
      ok: true,
      team_id: 'TTEST',
      url: 'https://sandbox-test.slack.com/',
      user_id: 'UBOTUSER',
      bot_id: 'BBOT',
    };
  if (method === 'bots.info') return { ok: true, bot: { id: 'BBOT', app_id: 'ATEST' } };
  if (method === 'users.info')
    return {
      ok: true,
      user: { id: args.user, team_id: 'TTEST', deleted: false, is_bot: false, is_app_user: false },
    };
  return {
    ok: true,
    channel: {
      id: args.channel,
      context_team_id: 'TTEST',
      is_channel: true,
      is_private: false,
      is_member: true,
      is_shared: false,
      is_ext_shared: false,
      is_pending_ext_shared: false,
    },
  };
}
test('preflight binds bot/app/workspace, both actors and public local channels, and checks only app liveness', async () => {
  const c = config();
  const api = async (method, args) => response(method, args);
  assert.equal((await preflight(c, api, async () => new Response('OK'))).botId, 'BBOT');
  for (const [method, replacement] of [
    ['auth.test', { ...response('auth.test'), team_id: 'TOTHER' }],
    ['auth.test', { ...response('auth.test'), url: 'https://production.slack.com' }],
    ['bots.info', { ok: true, bot: { id: 'BBOT', app_id: 'AOTHER' } }],
    ['users.info', { ok: true, user: { id: 'UALPHA', team_id: 'TOTHER', deleted: false } }],
    [
      'conversations.info',
      { ok: true, channel: { id: 'CAO', context_team_id: 'TTEST', is_private: true } },
    ],
  ])
    await assert.rejects(
      preflight(
        c,
        async (name, args) => (name === method ? replacement : response(name, args)),
        async () => new Response('OK'),
      ),
    );
  await assert.rejects(
    preflight(c, api, async () => new Response('', { status: 503 })),
    /APP_NOT_LIVE/,
  );
});
test('summary readback rejects duplicate identities, wrong attribution/roster/scores and malformed messages without printing values', () => {
  const c = config();
  const id = crypto.randomUUID();
  const text = `Yeti Man entry\nSmoke AO · ${c.date} · ${c.time} UTC\nActual starting temperature: 20°F · 2 points per PAX\nAttendance: <@UALPHA>\nSubmitted by <@UALPHA> · now\nLast modified by <@UBETA> · now\nEntry ID: ${id} · command`;
  const messages = [{ app_id: 'ATEST', bot_id: 'BBOT', text, ts: '100.100' }];
  const found = summaries(messages, c, 'BBOT');
  assert.equal(found.length, 1);
  verifySummary(found, {
    time: c.time,
    temperature: 20,
    points: 2,
    createdBy: 'UALPHA',
    updatedBy: 'UBETA',
    pax: ['UALPHA'],
    entryId: id,
  });
  for (const change of [
    { points: 5 },
    { updatedBy: 'UALPHA' },
    { pax: ['UFOREIGN'] },
    { entryId: crypto.randomUUID() },
  ]) {
    assert.throws(
      () =>
        verifySummary(found, {
          time: c.time,
          temperature: 20,
          points: 2,
          createdBy: 'UALPHA',
          updatedBy: 'UBETA',
          pax: ['UALPHA'],
          entryId: id,
          ...change,
        }),
      (error) => !String(error).includes('UALPHA'),
    );
  }
  assert.throws(() => verifySummary([...found, ...found], { time: c.time }), /SUMMARY_COUNT/);
  assert.equal(summaries([{ ...messages[0], app_id: 'AOTHER' }], c, 'BBOT').length, 0);
  assert.throws(
    () => summaries([{ ...messages[0], text: 'Yeti Man entry\nmalformed' }], c, 'BBOT'),
    /SUMMARY_SHAPE/,
  );
});

test('bounded history follows cursors and fails closed on incomplete or malformed readback', async () => {
  let count = 0;
  const messages = await history(async (_method, args) => {
    count++;
    if (!args.cursor)
      return {
        messages: [{ ts: '1.1', text: 'first' }],
        response_metadata: { next_cursor: 'next' },
      };
    return { messages: [{ ts: '2.2', text: 'second' }], has_more: false };
  }, 'CAO');
  assert.equal(messages.length, 2);
  assert.equal(count, 2);
  await assert.rejects(
    history(async () => ({ messages: [], has_more: true }), 'CAO'),
    /PAGINATION_INCOMPLETE/,
  );
  await assert.rejects(
    history(async () => ({ messages: 'secret' }), 'CAO'),
    /RESPONSE_INVALID/,
  );
  count = 0;
  await assert.rejects(
    history(async () => {
      count++;
      return { messages: [], response_metadata: { next_cursor: 'repeated' } };
    }, 'CAO'),
    /HISTORY_LIMIT/,
  );
  assert.equal(count, 10);
});
test('partial/skipped smoke cases cannot produce a passing command, even when the child process exits zero', () => {
  const partial = smokeEvidence({
    runId: crypto.randomUUID(),
    startedAt: now.toISOString(),
    results: { preflight: 'passed' },
  });
  assert.equal(smokeExitCode(0, partial), 1);
  const complete = smokeEvidence({
    runId: crypto.randomUUID(),
    startedAt: now.toISOString(),
    results: Object.fromEntries(smokeCases.map((id) => [id, 'passed'])),
  });
  assert.equal(complete.status, 'passed');
  assert.equal(complete.cases.find((item) => item.id === 'setup')?.evidence, 'operator');
  assert.equal(smokeExitCode(0, complete), 0);
  assert.equal(smokeExitCode(null, complete), 1);
  assert.equal(smokeExitCode(2, complete), 2);
});

test('a tunnel landing/interstitial HTML page is not accepted as app liveness', async () => {
  await assert.rejects(
    preflight(
      config(),
      async (method, args) => response(method, args),
      async () => new Response('<html>not the app</html>'),
    ),
    /APP_NOT_LIVE/,
  );
});

test('negative-case snapshots detect off-slot and block-only public output in either channel', () => {
  const c = config();
  const message = {
    ts: '1.0',
    app_id: c.appId,
    text: 'ordinary notice',
    blocks: [{ text: 'before' }],
  };
  const baseline = { ao: [message], other: [] };
  const snapshot = publicSnapshot(baseline, c, 'BBOT');
  for (const extra of [
    { ts: '2.0', app_id: c.appId, text: 'Yeti Man entry · 2026-11-30 · 06:00 UTC' },
    { ts: '2.0', bot_id: 'BBOT', text: 'Public validation error' },
    { ts: '2.0', app_id: c.appId, blocks: [{ text: 'Leaked private form' }] },
  ])
    assert.notEqual(publicSnapshot({ ...baseline, other: [extra] }, c, 'BBOT'), snapshot);
  assert.notEqual(
    publicSnapshot({ ao: [{ ...message, blocks: [{ text: 'changed' }] }], other: [] }, c, 'BBOT'),
    snapshot,
  );
  assert.notEqual(
    publicSnapshot(
      { ao: [{ ...message, attachments: [{ text: 'changed' }] }], other: [] },
      c,
      'BBOT',
    ),
    snapshot,
  );
  assert.equal(
    publicSnapshot(
      {
        ao: [{ ...message, reply_count: 2 }],
        other: [{ ts: '2.0', app_id: 'AOTHER', bot_id: 'BOTHER', text: 'Unrelated' }],
      },
      c,
      'BBOT',
    ),
    snapshot,
  );
});

test('live smoke reads configured regional timezones and rejects mismatched summary timezones', () => {
  const c = smokeConfig(
    ['--workspace', 'sandbox'],
    { ...env(), SLACK_SMOKE_TIMEZONE: 'America/Chicago' },
    now,
  );
  assert.equal(c.timezone, 'America/Chicago');
  const defaults = env();
  delete defaults.SLACK_SMOKE_TIMEZONE;
  assert.equal(smokeConfig(['--workspace', 'sandbox'], defaults, now).timezone, 'America/Chicago');
  const text = `Yeti Man entry\nSmoke AO · ${c.date} · ${c.time} America/Chicago\nActual starting temperature: 20°F · 2 points per PAX\nAttendance: <@UALPHA>\nSubmitted by <@UALPHA> · now\nLast modified by <@UBETA> · now\nEntry ID: ${crypto.randomUUID()} · command`;
  const message = { app_id: 'ATEST', bot_id: 'BBOT', text, ts: '100.100' };
  assert.equal(summaries([message], c, 'BBOT').length, 1);
  const unrelated = {
    ...message,
    text: text.replace(c.date, '2025-01-01').replace('America/Chicago', 'UTC'),
    ts: '90.90',
  };
  assert.equal(summaries([unrelated, message], c, 'BBOT').length, 1);
  assert.equal(summaries([unrelated], c, 'BBOT').length, 0);
  assert.throws(
    () => summaries([{ ...message, text: text.replace('America/Chicago', 'UTC') }], c, 'BBOT'),
    /SUMMARY_TIMEZONE/,
  );
  assert.throws(
    () =>
      smokeConfig(
        ['--workspace', 'sandbox'],
        { ...env(), SLACK_SMOKE_TIMEZONE: 'Not/A_Zone' },
        now,
      ),
    /SMOKE_TIMEZONE/,
  );
  assert.equal(
    smokeConfig(
      ['--workspace', 'sandbox'],
      { ...env(), SLACK_SMOKE_TIMEZONE: 'America/Chicago', SLACK_SMOKE_DATE: '2026-11-27' },
      new Date('2026-11-29T01:00:00Z'),
    ).timezone,
    'America/Chicago',
  );
  assert.throws(
    () =>
      smokeConfig(
        ['--workspace', 'sandbox'],
        { ...env(), SLACK_SMOKE_TIMEZONE: 'America/Chicago', SLACK_SMOKE_DATE: '2026-11-28' },
        new Date('2026-11-29T01:00:00Z'),
      ),
    /SMOKE_PAST/,
  );
});

test('readback handles Slack-flattened fallback text and the concise regional summary format', () => {
  const c = config();
  const rows = [
    `*AO* · 11-28-2026 · ${c.time} UTC`,
    '*Temperature*: 20°F (2 points)',
    '*PAX*: <@UALPHA>',
    '*Created by*: <@UALPHA> · 11-29-2026 @ 12:00:00 UTC',
    '*Last modified by*: <@UBETA> · 11-29-2026 @ 12:00:00 UTC',
    `*Entry ID*: ${crypto.randomUUID()}`,
  ];
  const message = {
    app_id: 'ATEST',
    bot_id: 'BBOT',
    ts: '1.1',
    text: ['Yeti Man entry', ...rows].join(' '),
    blocks: rows.map((text) => ({ type: 'section', text: { type: 'mrkdwn', text } })),
  };
  for (const candidate of [message, { ...message, blocks: undefined }]) {
    const entries = summaries([candidate], c, 'BBOT');
    assert.equal(entries.length, 1);
    verifySummary(entries, {
      time: c.time,
      temperature: 20,
      points: 2,
      pax: ['UALPHA'],
      createdBy: 'UALPHA',
      updatedBy: 'UBETA',
    });
  }
});

test('collapsed UX3 summary readback uses complete fallback for audit, bold users and timezone', () => {
  const c = config();
  const id = crypto.randomUUID();
  const body = `*Yeti Man Entry*\n*AO* · 11-28-2026 · ${c.time} UTC\n*Temperature*: 20°F (1 point)\n*PAX*: *<@UALPHA>*, *<@UBETA>*`;
  const text = `${body}\n    *Created by*: *<@UALPHA>* · 11-29-2026 @ 12:00 UTC\n    *Last modified by*: *<@UBETA>* · 11-29-2026 @ 12:00 UTC\n    *Entry ID*: ${id}\n    *Timezone*: UTC`;
  const entries = summaries(
    [
      {
        app_id: 'ATEST',
        bot_id: 'BBOT',
        ts: '1.1',
        text,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: body } }],
      },
    ],
    c,
    'BBOT',
  );
  assert.equal(entries.length, 1);
  verifySummary(entries, {
    entryId: id,
    time: c.time,
    temperature: 20,
    points: 1,
    pax: ['UALPHA', 'UBETA'],
    createdBy: 'UALPHA',
    updatedBy: 'UBETA',
  });
});
