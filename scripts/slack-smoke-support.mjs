import { z } from 'zod';

export const smokeCases = Object.freeze([
  'preflight',
  'setup',
  'ao_cancel',
  'ao_save',
  'non_ao_cancel',
  'non_ao_save',
  'modify_cancel',
  'modify_save',
  'duplicate',
  'concurrent',
  'invalid_future',
  'expired',
]);
export class SmokeFailure extends Error {}
export function requireSmoke(condition, code) {
  if (!condition) throw new SmokeFailure(code);
}
function decode(schema, value, code) {
  const result = schema.safeParse(value);
  requireSmoke(result.success, code);
  return result.data;
}
function origin(value, workspace = false) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new SmokeFailure('SMOKE_URL_REQUIRED');
  }
  requireSmoke(
    url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/',
    'SMOKE_HTTPS_ORIGIN_REQUIRED',
  );
  requireSmoke(
    workspace
      ? /^[a-z0-9-]+\.slack\.com$/.test(url.hostname)
      : !url.hostname.endsWith('.slack.com') &&
          !['example.com', 'localhost', '127.0.0.1', '[::1]'].includes(url.hostname),
    'SMOKE_URL_TARGET_INVALID',
  );
  return url.origin;
}
export function smokeConfig(args, env, now = new Date()) {
  requireSmoke(
    JSON.stringify(args) === JSON.stringify(['--workspace', 'sandbox']),
    'SMOKE_ARGUMENTS: use --workspace sandbox',
  );
  requireSmoke(env.NODE_ENV !== 'production' && !env.CI, 'SMOKE_PRODUCTION_OR_CI_DENIED');
  requireSmoke(
    env.SLACK_SMOKE_ISOLATED === 'sandbox' && env.SLACK_SMOKE_ALLOW_WRITES === 'sandbox',
    'SMOKE_ISOLATION_AND_WRITE_CONSENT_REQUIRED',
  );
  const id = (prefix) => z.string().regex(new RegExp(`^${prefix}[A-Z0-9]+$`));
  const raw = decode(
    z.object({
      SLACK_SMOKE_TEAM_ID: id('T'),
      SLACK_SMOKE_APP_ID: id('A'),
      SLACK_SMOKE_BOT_TOKEN: z.string().startsWith('xoxb-').min(10),
      SLACK_SMOKE_AO_CHANNEL_ID: id('C'),
      SLACK_SMOKE_NON_AO_CHANNEL_ID: id('C'),
      SLACK_SMOKE_ACTOR_A: id('U'),
      SLACK_SMOKE_ACTOR_B: id('U'),
      SLACK_SMOKE_WORKSPACE_URL: z.string(),
      SLACK_SMOKE_BASE_URL: z.string(),
      SLACK_SMOKE_DATE: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      SLACK_SMOKE_TIME: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      SLACK_SMOKE_TIMEZONE: z.string().default('America/Chicago'),
    }),
    env,
    'SMOKE_CONFIGURATION_REQUIRED: see docs/verification/manual-entry.md',
  );
  requireSmoke(
    raw.SLACK_SMOKE_AO_CHANNEL_ID !== raw.SLACK_SMOKE_NON_AO_CHANNEL_ID &&
      raw.SLACK_SMOKE_ACTOR_A !== raw.SLACK_SMOKE_ACTOR_B,
    'SMOKE_DISTINCT_CHANNELS_AND_ACTORS_REQUIRED',
  );
  let regionalToday;
  try {
    regionalToday = new Intl.DateTimeFormat('en-CA', {
      timeZone: raw.SLACK_SMOKE_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now);
  } catch {
    throw new SmokeFailure('SMOKE_TIMEZONE_INVALID');
  }
  const date = new Date(`${raw.SLACK_SMOKE_DATE}T00:00:00Z`);
  requireSmoke(
    Number.isFinite(date.getTime()) &&
      date.toISOString().slice(0, 10) === raw.SLACK_SMOKE_DATE &&
      raw.SLACK_SMOKE_DATE < regionalToday,
    'SMOKE_PAST_REGION_DATE_REQUIRED',
  );
  const [hour, minute] = raw.SLACK_SMOKE_TIME.split(':').map(Number);
  const next = (hour * 60 + minute + 1) % 1440;
  return {
    teamId: raw.SLACK_SMOKE_TEAM_ID,
    appId: raw.SLACK_SMOKE_APP_ID,
    token: raw.SLACK_SMOKE_BOT_TOKEN,
    aoChannel: raw.SLACK_SMOKE_AO_CHANNEL_ID,
    otherChannel: raw.SLACK_SMOKE_NON_AO_CHANNEL_ID,
    actorA: raw.SLACK_SMOKE_ACTOR_A,
    actorB: raw.SLACK_SMOKE_ACTOR_B,
    workspace: origin(raw.SLACK_SMOKE_WORKSPACE_URL, true),
    baseUrl: origin(raw.SLACK_SMOKE_BASE_URL),
    date: raw.SLACK_SMOKE_DATE,
    time: raw.SLACK_SMOKE_TIME,
    timezone: raw.SLACK_SMOKE_TIMEZONE,
    secondaryTime: `${String(Math.floor(next / 60)).padStart(2, '0')}:${String(next % 60).padStart(2, '0')}`,
  };
}
const readMethods = new Set([
  'auth.test',
  'bots.info',
  'users.info',
  'conversations.info',
  'conversations.history',
]);
export function slackReader(config, request = fetch) {
  return async (method, args = {}) => {
    requireSmoke(readMethods.has(method), 'READ_METHOD_REQUIRED');
    let response;
    try {
      response = await request(`https://slack.com/api/${method}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${config.token}`,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams(args),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new SmokeFailure('SLACK_TRANSPORT_FAILED');
    }
    requireSmoke(response.status !== 429, 'SLACK_RATE_LIMITED: wait before retrying');
    requireSmoke(response.ok, 'SLACK_HTTP_FAILED');
    let body;
    try {
      body = await response.json();
    } catch {
      throw new SmokeFailure('SLACK_RESPONSE_INVALID');
    }
    requireSmoke(body?.ok === true, 'SLACK_API_REJECTED: check token scopes and installation');
    return body;
  };
}
export async function preflight(config, api, request = fetch) {
  const auth = decode(
    z.object({ team_id: z.string(), url: z.string(), bot_id: z.string(), user_id: z.string() }),
    await api('auth.test'),
    'SLACK_IDENTITY_INVALID',
  );
  requireSmoke(
    auth.team_id === config.teamId && origin(auth.url, true) === config.workspace,
    'SANDBOX_IDENTITY_MISMATCH',
  );
  const bot = decode(
    z.object({ bot: z.object({ id: z.string(), app_id: z.string() }) }),
    await api('bots.info', { bot: auth.bot_id }),
    'BOT_RESPONSE_INVALID',
  ).bot;
  requireSmoke(bot.id === auth.bot_id && bot.app_id === config.appId, 'SANDBOX_APP_MISMATCH');
  for (const actor of [config.actorA, config.actorB]) {
    const { user } = decode(
      z.object({
        user: z.object({
          id: z.string(),
          team_id: z.string(),
          deleted: z.boolean(),
          is_bot: z.boolean().optional(),
          is_app_user: z.boolean().optional(),
        }),
      }),
      await api('users.info', { user: actor }),
      'ACTOR_RESPONSE_INVALID',
    );
    requireSmoke(
      user.id === actor &&
        user.team_id === config.teamId &&
        !user.deleted &&
        !user.is_bot &&
        !user.is_app_user &&
        actor !== auth.user_id,
      'SANDBOX_ACTOR_INVALID',
    );
  }
  for (const channelId of [config.aoChannel, config.otherChannel]) {
    const { channel } = decode(
      z.object({
        channel: z.object({
          id: z.string(),
          context_team_id: z.string(),
          is_channel: z.literal(true),
          is_private: z.literal(false),
          is_member: z.literal(true),
          is_shared: z.literal(false),
          is_ext_shared: z.literal(false),
          is_pending_ext_shared: z.literal(false),
          is_org_shared: z.boolean().optional(),
          is_archived: z.boolean().optional(),
          is_frozen: z.boolean().optional(),
          is_read_only: z.boolean().optional(),
        }),
      }),
      await api('conversations.info', { channel: channelId }),
      'SANDBOX_CHANNEL_INVALID',
    );
    requireSmoke(
      channel.id === channelId &&
        channel.context_team_id === config.teamId &&
        !channel.is_org_shared &&
        !channel.is_archived &&
        !channel.is_frozen &&
        !channel.is_read_only,
      'SANDBOX_CHANNEL_INVALID',
    );
  }
  let health;
  try {
    health = await request(`${config.baseUrl}/health/live`, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new SmokeFailure('APP_NOT_LIVE');
  }
  requireSmoke(health.ok && (await health.text()).trim() === 'OK', 'APP_NOT_LIVE');
  return { botId: auth.bot_id };
}
export async function history(api, channel) {
  const messages = [];
  let cursor = '';
  for (let page = 0; page < 10; page++) {
    const body = decode(
      z.object({
        messages: z.array(
          z.object({
            ts: z.string(),
            text: z.string().optional(),
            blocks: z.array(z.unknown()).optional(),
            attachments: z.array(z.unknown()).optional(),
            app_id: z.string().optional(),
            bot_id: z.string().optional(),
          }),
        ),
        has_more: z.boolean().optional(),
        response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
      }),
      await api('conversations.history', { channel, limit: '100', ...(cursor ? { cursor } : {}) }),
      'HISTORY_RESPONSE_INVALID',
    );
    messages.push(...body.messages);
    cursor = body.response_metadata?.next_cursor ?? '';
    if (!cursor) {
      requireSmoke(!body.has_more, 'HISTORY_PAGINATION_INCOMPLETE');
      return messages;
    }
  }
  throw new SmokeFailure('HISTORY_LIMIT_REACHED: use an isolated low-volume sandbox channel');
}
function summaryBody(message) {
  const sections = (message.blocks ?? []).flatMap((block) => {
    const parsed = z
      .object({
        type: z.literal('section'),
        text: z.object({ type: z.enum(['mrkdwn', 'plain_text']), text: z.string() }),
      })
      .safeParse(block);
    return parsed.success ? [parsed.data.text.text] : [];
  });
  return sections.length ? sections.join('\n') : message.text;
}
export function summaries(messages, config, botId) {
  return messages
    .filter(
      (message) =>
        message.app_id === config.appId &&
        message.bot_id === botId &&
        /^\*?Yeti Man [Ee]ntry/.test(message.text ?? ''),
    )
    .flatMap((message) => {
      const text = message.text?.startsWith('*Yeti Man Entry*')
        ? message.text
        : summaryBody(message);
      const reference =
        /· (\d{4}-\d{2}-\d{2}|\d{2}-\d{2}-\d{4}) · (\d{2}:\d{2})(?: ([A-Za-z0-9_+/-]+))?/.exec(
          text,
        );
      requireSmoke(reference, 'SUMMARY_SHAPE');
      const date = /^\d{2}-/.test(reference[1])
        ? reference[1].replace(/^(\d{2})-(\d{2})-(\d{4})$/, '$3-$1-$2')
        : reference[1];
      if (date !== config.date || ![config.time, config.secondaryTime].includes(reference[2]))
        return [];
      const score =
        /\*Temperature\*: (-?\d+)°F \((\d+) points?\)/.exec(text) ??
        /Actual starting temperature: (-?\d+)°F · (\d+) points? per PAX/.exec(text);
      const id = /Entry ID\*?: ([0-9a-f-]{36})/.exec(text)?.[1];
      const createdBy =
        /Created by\*: \*?<@([A-Z0-9]+)>/.exec(text)?.[1] ??
        /Submitted by <@([A-Z0-9]+)>/.exec(text)?.[1];
      const updatedBy = /Last modified by(?:\*:)? \*?<@([A-Z0-9]+)>/.exec(text)?.[1];
      const attendance =
        /PAX\*: ((?:\*?<@[A-Z0-9]+>\*?(?:, )?)+)/.exec(text)?.[1] ??
        /Attendance: ((?:<@[A-Z0-9]+>(?:, )?)+)/.exec(text)?.[1];
      requireSmoke(
        score && z.uuid().safeParse(id).success && createdBy && updatedBy && attendance,
        'SUMMARY_SHAPE',
      );
      const timezone = reference[3] ?? /Timezone\*: ([A-Za-z0-9_+/-]+)/.exec(text)?.[1];
      requireSmoke(timezone === config.timezone, 'SUMMARY_TIMEZONE');
      return [
        {
          entryId: id,
          date,
          time: reference[2],
          timezone,
          temperature: Number(score[1]),
          points: Number(score[2]),
          createdBy,
          updatedBy,
          pax: [...attendance.matchAll(/<@([A-Z0-9]+)>/g)].map((match) => match[1]),
          text,
          ts: message.ts,
        },
      ];
    });
}
export function verifySummary(entries, expected) {
  const matches = entries.filter((entry) => entry.time === expected.time);
  requireSmoke(matches.length === 1, 'SUMMARY_COUNT');
  const entry = matches[0];
  for (const field of ['entryId', 'temperature', 'points', 'createdBy', 'updatedBy'])
    if (expected[field] !== undefined)
      requireSmoke(entry[field] === expected[field], 'SUMMARY_FACT_MISMATCH');
  if (expected.pax)
    requireSmoke(
      JSON.stringify([...entry.pax].sort()) === JSON.stringify([...expected.pax].sort()),
      'SUMMARY_PAX_MISMATCH',
    );
  return entry;
}
export function smokeEvidence({ runId, startedAt, results }, completedAt = new Date()) {
  decode(
    z.object({ runId: z.uuid(), startedAt: z.iso.datetime() }),
    { runId, startedAt },
    'EVIDENCE_METADATA_INVALID',
  );
  const cases = smokeCases.map((id) => ({
    id,
    status: ['passed', 'failed'].includes(results[id]) ? results[id] : 'not_run',
    evidence:
      id === 'preflight'
        ? 'readback'
        : id === 'setup'
          ? 'operator'
          : ['concurrent', 'invalid_future', 'expired'].includes(id)
            ? 'operator_and_readback'
            : 'readback_and_operator',
  }));
  return {
    schemaVersion: 1,
    runId,
    startedAt,
    completedAt: completedAt.toISOString(),
    node: process.version,
    workspace: 'sandbox',
    status: cases.every((item) => item.status === 'passed')
      ? 'passed'
      : cases.some((item) => item.status === 'failed')
        ? 'failed'
        : 'incomplete',
    cases,
  };
}

export function smokeExitCode(status, evidence) {
  return status === 0 ? (evidence.status === 'passed' ? 0 : 1) : (status ?? 1);
}

export function publicSnapshot(channels, config, botId) {
  const output = Object.entries(channels).flatMap(([channel, messages]) =>
    messages
      .filter((message) => message.app_id === config.appId || message.bot_id === botId)
      .map((message) => ({
        channel,
        ts: message.ts,
        text: message.text ?? '',
        blocks: message.blocks ?? [],
        attachments: message.attachments ?? [],
      })),
  );
  output.sort((a, b) => a.channel.localeCompare(b.channel) || a.ts.localeCompare(b.ts));
  return JSON.stringify(output);
}
