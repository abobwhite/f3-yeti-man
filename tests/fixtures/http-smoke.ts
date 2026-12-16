import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspaceContextProvider } from '../../src/modules/workspace-foundation/context.ts';
import { BOT_SCOPES } from '../../src/modules/workspace-foundation/installations.ts';
import { openIntegrationDatabase } from '../integration/database-harness.ts';

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing test port');
  return address.port;
}
async function close(server: Server) {
  if (server.listening)
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
}
export async function httpSmoke(
  options: {
    seedProfile?: unknown;
    connectRegion?: boolean;
    downrangeChannelId?: string;
    nationMessage?: Record<string, unknown>;
    nationRead?: (url: URL) => unknown;
    nationWrite?: (body: unknown) => unknown;
  } = {},
) {
  const harness = await openIntegrationDatabase();
  const views = new Map<string, Record<string, unknown>>();
  const messages = new Map<
    string,
    { channel: string; ts: string; text: string; blocks: unknown[]; thread_ts?: string }
  >();
  const privateMessages = new Map<
    string,
    { channel: string; ts: string; text: string; blocks: unknown[]; thread_ts?: string }
  >();
  const methods: string[] = [];
  const responses: Record<string, unknown>[] = [];
  let sequence = 0;
  let publicSummariesBlocked = false;
  const slack = createServer(async (request, response) => {
    const parts: Buffer[] = [];
    for await (const part of request) parts.push(Buffer.from(part));
    const raw = Buffer.concat(parts).toString();
    const args = request.headers['content-type']?.includes('application/json')
      ? JSON.parse(raw)
      : Object.fromEntries(new URLSearchParams(raw));
    const method = request.url?.split('/').at(-1) ?? '';
    methods.push(method);
    if (method === 'chat.postMessage' && args.channel?.startsWith('C') && publicSummariesBlocked) {
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' });
      response.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
      return;
    }
    let result: unknown = { ok: false, error: 'unexpected_test_method' };
    if (method === 'response') {
      responses.push(args);
      result = { ok: true };
    }
    if (method === 'oauth.v2.access')
      result = {
        ok: true,
        access_token: 'xoxb-local-http-fixture',
        token_type: 'bot',
        scope: BOT_SCOPES.join(','),
        bot_user_id: 'UBOT',
        app_id: 'ALOCAL',
        team: { id: 'TLOCAL', name: 'Synthetic' },
        authed_user: { id: 'UADMIN' },
        is_enterprise_install: false,
      };
    if (method === 'auth.test')
      result = { ok: true, team_id: 'TLOCAL', user_id: 'UBOT', bot_id: 'BBOT' };
    if (method === 'users.info')
      result = {
        ok: true,
        user: {
          id: args.user,
          team_id: 'TLOCAL',
          deleted: false,
          is_bot: args.user === 'UBOT' || (options.nationMessage && args.user === 'UF3') === true,
          ...(args.user === 'UF3' ? { profile: { bot_id: 'BF3' } } : {}),
          is_app_user: false,
          is_admin: args.user === 'UADMIN',
        },
      };
    if (method === 'users.list')
      result = {
        ok: true,
        members: ['UPAX', 'UOTHER', 'UADMIN'].map((id) => ({
          id,
          team_id: 'TLOCAL',
          deleted: false,
          is_bot: false,
        })),
        response_metadata: { next_cursor: '' },
      };
    if (method === 'conversations.history')
      result = { ok: true, messages: options.nationMessage ? [options.nationMessage] : [] };
    if (method === 'conversations.list')
      result = {
        ok: true,
        channels: options.downrangeChannelId
          ? [{ id: options.downrangeChannelId, name: 'downrange' }]
          : [],
      };
    if (method === 'conversations.info')
      result = {
        ok: true,
        channel: {
          id: args.channel,
          name: args.channel === options.downrangeChannelId ? 'downrange' : 'ao-smoke',
          context_team_id: 'TLOCAL',
          is_channel: true,
          is_private: false,
          is_member: true,
          is_shared: false,
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_org_shared: false,
        },
      };
    if (method === 'conversations.members')
      result = { ok: true, members: ['UADMIN', 'UOTHER', 'UPAX', 'UBOT'] };
    if (['views.open', 'views.push', 'views.update', 'views.publish'].includes(method)) {
      const view = typeof args.view === 'string' ? JSON.parse(args.view) : args.view;
      const id =
        args.view_id ??
        (args.external_id
          ? [...views.values()].find((v) => v.external_id === args.external_id)?.id
          : `V${++sequence}`);
      if (!id) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'not_found' }));
        return;
      }
      const parent =
        method === 'views.push'
          ? [...views.values()].findLast((v) => v.type === 'modal')
          : undefined;
      const previous = parent?.id ?? views.get(id)?.previous_view_id;
      views.set(id, {
        ...view,
        ...(previous ? { previous_view_id: previous } : {}),
        id,
        hash: `hash-${++sequence}`,
      });
      result = { ok: true, view: views.get(id) };
    }
    if (method === 'chat.postMessage') {
      const ts = `100.${++sequence}`;
      const message = {
        channel: args.channel.startsWith('U') ? `D${args.channel}` : args.channel,
        ts,
        ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
        text: args.text,
        blocks: typeof args.blocks === 'string' ? JSON.parse(args.blocks) : args.blocks,
      };
      if (args.channel.startsWith('U')) privateMessages.set(`${message.channel}:${ts}`, message);
      else messages.set(`${message.channel}:${ts}`, message);
      result = { ok: true, channel: message.channel, ts, message };
    }
    if (method === 'chat.update') {
      const message =
        messages.get(`${args.channel}:${args.ts}`) ??
        privateMessages.get(`${args.channel}:${args.ts}`);
      if (message) {
        Object.assign(message, {
          text: args.text,
          ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}),
          blocks: typeof args.blocks === 'string' ? JSON.parse(args.blocks) : args.blocks,
        });
        result = { ok: true, channel: args.channel, ts: args.ts };
      }
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(result));
  });
  const reserve = createServer();
  let settings: Record<string, string> = {};
  let previous: Record<string, string | undefined> = {};
  let runtime: typeof import('../../src/app.ts') | undefined;
  let base = '';
  let seedDirectory: string | undefined;
  const originalFetch = globalThis.fetch;
  const f3Requests: URL[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== 'https://f3-fixture.invalid') {
      if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
        throw new Error('UNEXPECTED_HTTP_SMOKE_ORIGIN');
      return originalFetch(input, init);
    }
    const authorization = new Headers(init?.headers).get('Authorization');
    if (
      authorization &&
      !['Bearer synthetic-http-fixture-key', 'Bearer synthetic-regional-key'].includes(
        authorization,
      )
    )
      throw new Error('UNEXPECTED_HTTP_SMOKE_CREDENTIAL');
    if (
      authorization === 'Bearer synthetic-http-fixture-key' &&
      !(url.pathname === '/v1/org' && url.searchParams.get('orgTypes[0]') === 'region')
    )
      throw Error('DISCOVERY_CREDENTIAL_USED_FOR_REGION_DATA');
    f3Requests.push(url);
    const nation =
      init?.method === 'POST' && url.pathname === '/v1/event-instance'
        ? await options.nationWrite?.(JSON.parse(String(init.body)))
        : await options.nationRead?.(url);
    if (nation !== undefined) return nation instanceof Response ? nation : Response.json(nation);
    if (url.pathname === '/v1/org/mine')
      return Response.json({ orgs: [{ id: 10, roles: ['editor'] }] });
    const org = {
      id: 10,
      parentId: null,
      name: 'Synthetic F3 region',
      orgType: 'region',
      isActive: true,
      meta: null,
    };
    if (url.pathname === '/v1/org/id/10') return Response.json({ org });
    if (url.pathname === '/v1/org') {
      const multi =
        options.seedProfile &&
        typeof options.seedProfile === 'object' &&
        'aos' in options.seedProfile &&
        Array.isArray(options.seedProfile.aos) &&
        options.seedProfile.aos.length === 2;
      const aos = [
        {
          id: 20,
          parentId: 10,
          name: 'Smoke AO',
          orgType: 'ao',
          isActive: true,
          meta: { slack_channel_id: 'CAO' },
        },
        ...(multi
          ? [
              {
                id: 21,
                parentId: 10,
                name: 'Other AO',
                orgType: 'ao',
                isActive: true,
                meta: { slack_channel_id: 'CRANDOM' },
              },
            ]
          : []),
      ];
      const rows = url.searchParams.get('orgTypes[0]') === 'region' ? [org] : aos;
      return Response.json({ orgs: rows, total: rows.length });
    }
    if (url.pathname === '/v1/event') {
      const multi =
        options.seedProfile &&
        typeof options.seedProfile === 'object' &&
        'aos' in options.seedProfile &&
        Array.isArray(options.seedProfile.aos) &&
        options.seedProfile.aos.length === 2;
      const events = [
        'monday',
        'tuesday',
        'wednesday',
        'thursday',
        'friday',
        'saturday',
        'sunday',
      ].map((dayOfWeek, i) => ({
        id: 100 + i,
        isActive: true,
        isPrivate: false,
        dayOfWeek,
        startTime: '0530',
        parents: [{ parentId: 20 }],
        regions: [{ regionId: 10 }],
        eventTypes: [{ eventCategory: 'first_f' }],
      }));
      if (multi) {
        const slots = [
          [20, 'monday', '0515'],
          [20, 'wednesday', '0530'],
          [21, 'tuesday', '0530'],
          [21, 'thursday', '0630'],
          [21, 'friday', '0515'],
        ] as const;
        const workouts = slots.map(([ao, dayOfWeek, startTime], i) => ({
          ...events[0],
          id: 100 + i,
          parents: [{ parentId: ao }],
          dayOfWeek,
          startTime,
        }));
        return Response.json({ events: workouts, totalCount: workouts.length });
      }
      return Response.json({ events, totalCount: events.length });
    }
    throw new Error('Unexpected synthetic F3 request');
  };
  async function dispose() {
    try {
      await runtime?.stopApp();
    } finally {
      try {
        await Promise.all([close(slack), close(reserve)]);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        globalThis.fetch = originalFetch;
        await harness.close();
        if (seedDirectory) await rm(seedDirectory, { recursive: true, force: true });
      }
    }
  }
  try {
    const slackPort = await listen(slack);
    const appPort = await listen(reserve);
    await close(reserve);
    let seedFile = '';
    if (options.seedProfile) {
      seedDirectory = await mkdtemp(join(tmpdir(), 'yeti-seed-http-'));
      seedFile = join(seedDirectory, 'profile.json');
      await writeFile(
        seedFile,
        JSON.stringify({
          ...(options.seedProfile as object),
          f3NationApiKey: 'synthetic-regional-key',
        }),
        { mode: 0o600 },
      );
    }
    settings = {
      SLACK_SIGNING_SECRET: 'local-http-signing-secret',
      SLACK_CLIENT_ID: '123.456',
      SLACK_CLIENT_SECRET: 'local-http-client',
      SLACK_APP_ID: 'ALOCAL',
      TOKEN_ENCRYPTION_KEYS_JSON: JSON.stringify({
        current: 'v1',
        keys: { v1: Buffer.alloc(32, 7).toString('base64') },
      }),
      SLACK_API_URL: `http://127.0.0.1:${slackPort}/api/`,
      F3_NATION_BASE_URL: 'https://f3-fixture.invalid',
      F3_NATION_APP_KEY: 'synthetic-http-fixture-key',
      PORT: String(appPort),
      DEV_DB_MODE: harness.mode,
      MONGODB_URI: harness.uri,
      MONGODB_DATABASE: harness.connection.db.databaseName,
      DEV_SEED_FILE: seedFile,
    };
    previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
    Object.assign(process.env, settings);
    base = `http://127.0.0.1:${appPort}`;
    runtime = await import('../../src/app.ts');
    const page = await fetch(`${base}/slack/install`);
    const state = /state=([0-9a-f]{64})/.exec(await page.text())?.[1];
    const cookie = page.headers.get('set-cookie')?.split(';')[0];
    if (!state || !cookie) throw new Error('Missing local OAuth state');
    const installed = await fetch(`${base}/slack/oauth_redirect?code=local-code&state=${state}`, {
      headers: { cookie },
    });
    if (installed.status !== 200) throw new Error('Local OAuth failed');
    if (!options.seedProfile && options.connectRegion !== false) {
      const contexts = createWorkspaceContextProvider(
        harness.connection.db,
        harness.connection.client,
        'ALOCAL',
      );
      const context = await contexts.resolveWorkspaceContext({
        teamId: 'TLOCAL',
        actorUserId: 'UADMIN',
        appId: 'ALOCAL',
      });
      await runtime.regionConnections.save(
        context,
        10,
        'synthetic-regional-key',
        0,
        crypto.randomUUID(),
      );
    }
  } catch (error) {
    await dispose();
    throw error;
  }
  async function send(body: URLSearchParams, timestamp = String(Math.floor(Date.now() / 1000))) {
    const raw = body.toString();
    const signature = `v0=${createHmac('sha256', settings.SLACK_SIGNING_SECRET).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
    return fetch(`${base}/slack/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': signature,
      },
      body: raw,
    });
  }
  async function payload(type: string, actor: string, extra: Record<string, unknown>) {
    const result = await send(
      new URLSearchParams({
        payload: JSON.stringify({
          type,
          api_app_id: 'ALOCAL',
          team: { id: 'TLOCAL' },
          user: { id: actor },
          trigger_id: randomUUID(),
          ...extra,
        }),
      }),
    );
    if (
      type === 'view_closed' &&
      extra.view &&
      typeof extra.view === 'object' &&
      'id' in extra.view &&
      'previous_view_id' in extra.view
    )
      views.delete(String(extra.view.id));
    return result;
  }
  return {
    harness,
    f3Requests,
    views,
    messages,
    privateMessages,
    blockPublicSummaries(value: boolean) {
      publicSummariesBlocked = value;
    },
    methods,
    responses,
    runtime,
    base,
    send,
    async event(body: unknown, timestamp = String(Math.floor(Date.now() / 1000))) {
      const raw = JSON.stringify(body);
      const signature = `v0=${createHmac('sha256', settings.SLACK_SIGNING_SECRET).update(`v0:${timestamp}:${raw}`).digest('hex')}`;
      return fetch(`${base}/slack/events`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-slack-request-timestamp': timestamp,
          'x-slack-signature': signature,
        },
        body: raw,
      });
    },
    payload,
    async command(actor: string, channel: string, text = 'log') {
      return send(
        new URLSearchParams({
          command: '/yeti',
          team_id: 'TLOCAL',
          user_id: actor,
          channel_id: channel,
          text,
          trigger_id: randomUUID(),
          api_app_id: 'ALOCAL',
          response_url: `${settings.SLACK_API_URL}response`,
        }),
      );
    },
    close: dispose,
  };
}
export async function eventually(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Local HTTP smoke timed out');
}
