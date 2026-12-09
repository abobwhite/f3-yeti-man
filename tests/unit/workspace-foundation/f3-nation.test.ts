import assert from 'node:assert/strict';
import test from 'node:test';
import { createF3NationClient } from '../../../src/modules/workspace-foundation/f3-nation/client.ts';
import { createF3Directory } from '../../../src/modules/workspace-foundation/f3-nation/directory.ts';

const org = (id: number, orgType = 'ao', parentId: number | null = 10) => ({
  id,
  orgType,
  parentId,
  name: `Org ${id}`,
  isActive: true,
  meta: { slack_channel_id: `C${id}` },
});
const event = (id: number, dayOfWeek = 'monday', startTime = '0530') => ({
  id,
  isActive: true,
  isPrivate: false,
  dayOfWeek,
  startTime,
  parents: [{ parentId: 20 }],
  regions: [{ regionId: 10 }],
  eventTypes: [{ eventCategory: 'first_f' }],
});

test('configured API origin confines authenticated requests and keeps public reads key-free', async () => {
  for (const baseUrl of ['https://staging.api.f3nation.com/', 'https://f3-fixture.invalid']) {
    const calls: string[] = [];
    const api = createF3NationClient({
      baseUrl,
      apiKey: 'synthetic-environment-key',
      fetch: async (input, init) => {
        const url = new URL(String(input));
        assert.equal(url.origin, new URL(baseUrl).origin);
        calls.push(url.pathname);
        assert.equal(init?.redirect, 'error');
        assert.equal(
          new Headers(init?.headers).get('Authorization'),
          calls.length === 1 ? null : 'Bearer synthetic-environment-key',
        );
        return Response.json({});
      },
    });
    await api.get('/v1/org');
    await api.get('/v1/event', {}, true);
    for (const path of ['https://api.f3nation.com/v1/org', '//foreign.invalid/v1/org', '/other'])
      await assert.rejects(api.get(path, {}, true), /F3_API_INVALID_REQUEST/);
    assert.deepEqual(calls, ['/v1/org', '/v1/event']);
  }
});

test('invalid configured origins fail without exposing credentials or configuration values', () => {
  for (const baseUrl of [
    'not-a-url',
    'http://staging.api.f3nation.com',
    'https://secret@staging.api.f3nation.com',
    'https://staging.api.f3nation.com/v1',
    'https://staging.api.f3nation.com?key=secret',
    'https://staging.api.f3nation.com#secret',
  ])
    assert.throws(() => createF3NationClient({ baseUrl }), /^Error: F3_API_INVALID_BASE_URL$/);
});

test('the transport fallback is the staging API', async () => {
  const api = createF3NationClient({
    fetch: async (input) => {
      assert.equal(new URL(String(input)).origin, 'https://staging.api.f3nation.com');
      return Response.json({});
    },
  });
  await api.get('/v1/org');
});
test('directory pages all AOs/events, uses official IDs, deduplicates times and retains workout AOs without weekly defaults', async () => {
  const calls: URL[] = [];
  const api = createF3NationClient({
    apiKey: 'private-key',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      calls.push(url);
      assert.equal(init?.method, 'GET');
      assert.equal(new Headers(init?.headers).get('Client'), 'f3-yeti-man');
      const page = Number(url.searchParams.get('pageIndex'));
      if (url.pathname === '/v1/org/id/10') return Response.json({ org: org(10, 'region', null) });
      if (url.pathname === '/v1/org') {
        assert.equal(url.searchParams.get('parentOrgIds[0]'), '10');
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer private-key');
        return Response.json({ orgs: page === 0 ? [org(20)] : [org(21)], total: 2 });
      }
      assert.equal(url.searchParams.get('regionIds[0]'), '10');
      return Response.json({
        events:
          page === 0
            ? [event(1)]
            : [
                event(2),
                event(3, 'wednesday', '06:15'),
                { ...event(4), parents: [{ parentId: 21 }], dayOfWeek: null, startTime: null },
              ],
        totalCount: 4,
      });
    },
  });
  const directory = createF3Directory(api);
  const value = await directory.region(10);
  assert.deepEqual(
    value.aos.map((a) => [a.id, a.schedule]),
    [
      [20, { mon: ['05:30'], wed: ['06:15'] }],
      [21, {}],
    ],
  );
  assert.equal(value.aos[0].suggestedChannelId, 'C20');
  await directory.region(10);
  assert.equal(calls.length, 5, 'fresh bounded cache avoids repeated regional reads');
});

test('region search is public, bounded and filters wrong types/inactive results', async () => {
  const api = createF3NationClient({
    apiKey: 'do-not-send',
    fetch: async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.searchParams.get('searchTerm'), 'King');
      assert.equal(new Headers(init?.headers).get('Authorization'), null);
      return Response.json({
        orgs: [org(10, 'region'), org(11), { ...org(12, 'region'), isActive: false }],
        total: 3,
      });
    },
  });
  assert.deepEqual(await createF3Directory(api).searchRegions('King'), [
    { id: 10, name: 'Org 10' },
  ]);
});

test('transport sanitizes failures, rejects redirects/oversized responses and never retries rate limits inline', async () => {
  for (const response of [
    new Response('secret prose', { status: 401 }),
    new Response('', { status: 429, headers: { 'Retry-After': '60' } }),
    new Response('', { status: 302, headers: { Location: 'https://elsewhere.invalid' } }),
    new Response('x'.repeat(1_048_577)),
    new Response('not-json'),
  ]) {
    const api = createF3NationClient({ fetch: async () => response });
    await assert.rejects(api.get('/v1/org'), /F3_API_(UNAVAILABLE|RATE_LIMITED|INVALID_RESPONSE)/);
  }
  await assert.rejects(
    createF3NationClient({
      fetch: async () => {
        throw new Error('private-key');
      },
    }).get('/v1/org'),
    /^Error: F3_API_UNAVAILABLE$/,
  );
});

test('catalog fails closed on foreign membership, invalid times and incomplete pagination', async () => {
  for (const bad of ['foreign', 'time', 'empty']) {
    const api = createF3NationClient({
      fetch: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.includes('/id/')) return Response.json({ org: org(10, 'region', null) });
        if (url.pathname === '/v1/org')
          return Response.json({
            orgs: bad === 'empty' ? [] : [{ ...org(20), parentId: bad === 'foreign' ? 99 : 10 }],
            total: 1,
          });
        return Response.json({ events: [event(1, 'monday', '2500')], totalCount: 1 });
      },
    });
    await assert.rejects(createF3Directory(api).region(10), /F3_API_(INVALID_RESPONSE|INCOMPLETE)/);
  }
});

test('setup includes only organizations with active public first-F workouts, not generic channel organizations', async () => {
  const api = createF3NationClient({
    fetch: async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes('/id/')) return Response.json({ org: org(10, 'region', null) });
      if (url.pathname === '/v1/org')
        return Response.json({ orgs: [20, 21, 22, 23, 24, 25].map((id) => org(id)), total: 6 });
      return Response.json({
        events: [
          event(1),
          { ...event(2), parents: [{ parentId: 21 }], eventTypes: [{ eventCategory: 'second_f' }] },
          { ...event(3), parents: [{ parentId: 22 }], isPrivate: true },
          { ...event(4), parents: [{ parentId: 23 }], isActive: false },
          { ...event(5), parents: [{ parentId: 24 }], dayOfWeek: null, startTime: null },
        ],
        totalCount: 5,
      });
    },
  });
  assert.deepEqual(
    (await createF3Directory(api).region(10)).aos.map((a) => a.id),
    [20, 24],
  );
});

test('a failed F3 Nation App read exposes only a numeric HTTP status for exact missing identity handling', async () => {
  const client = createF3NationClient({
    fetch: async () => new Response('private upstream error body', { status: 404 }),
  });
  await assert.rejects(
    () => client.get('/v1/slack/user/TONE/UPAX', {}, true),
    (error: unknown) =>
      error instanceof Error &&
      error.message === 'F3_API_UNAVAILABLE' &&
      'status' in error &&
      error.status === 404 &&
      !error.message.includes('private'),
  );
});

test('event-instance writes stay on the authenticated configured origin without redirects or automatic retries', async () => {
  let calls = 0;
  const body = {
    id: 30,
    orgId: 20,
    startDate: '2026-12-02',
    meta: { custom: 'keep', weather: { temperature_f: 20.5 } },
  };
  const api = createF3NationClient({
    baseUrl: 'https://f3-fixture.invalid',
    apiKey: 'synthetic-key',
    fetch: async (url, init) => {
      calls++;
      assert.equal(String(url), 'https://f3-fixture.invalid/v1/event-instance');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'error');
      assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer synthetic-key');
      assert.equal(new Headers(init?.headers).get('Content-Type'), 'application/json');
      assert.deepEqual(JSON.parse(String(init?.body)), body);
      return Response.json(body);
    },
  });
  assert.deepEqual(await api.updateEventInstance(body), body);
  assert.equal(calls, 1);
  await assert.rejects(
    createF3NationClient({
      fetch: async () => {
        assert.fail('no anonymous write');
      },
    }).updateEventInstance(body),
    /WRITE_UNAUTHORIZED/,
  );
});
