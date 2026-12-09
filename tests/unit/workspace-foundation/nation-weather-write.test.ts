import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationWeatherWriter } from '../../../src/modules/workspace-foundation/f3-nation/weather-write.ts';

const input = {
  eventInstanceId: 30,
  regionId: 10,
  aoId: 20,
  localDate: '2026-12-02',
  temperatureF: 20.5,
  operationId: '00000000-0000-4000-8000-000000000001',
  actor: { nationUserId: 1, teamId: 'TONE', userId: 'UONE' },
};
const event = () => ({
  id: 30,
  orgId: 20,
  startDate: '2026-12-02',
  isActive: true,
  isPrivate: false,
  org: { id: 20, parentId: 10 },
  meta: { custom: { nested: ['preserve', 2] }, downrange_posts: [{ channel: 'CDOWN', ts: '1.1' }] },
});

test('explicit temperature addition reads fresh metadata, preserves all siblings and confirms F3 Nation App before returning', async () => {
  let state: Record<string, unknown> = event(),
    writes = 0,
    authorized = 0;
  const writer = createNationWeatherWriter({
    api: {
      async get() {
        return structuredClone(state);
      },
      async updateEventInstance(body) {
        writes++;
        assert.deepEqual(body.meta.custom, event().meta.custom);
        assert.deepEqual(body.meta.downrange_posts, event().meta.downrange_posts);
        assert.equal(body.id, 30);
        assert.equal(body.orgId, 20);
        assert.equal(body.startDate, input.localDate);
        state = { ...state, meta: body.meta };
        return state;
      },
    },
    authorize: async () => {
      authorized++;
    },
    now: () => new Date('2026-12-09T12:00:00Z'),
  });
  const result = await writer.add(input);
  assert.equal(result.status, 'confirmed');
  assert.equal(writes, 1);
  assert.equal(authorized, 1);
  assert.equal(result.weather.temperature_f, 20.5);
  assert.equal(result.weather.source, 'manual');
  assert.equal(result.weather.status, 'captured');
  assert.equal(result.weather.operation_id, input.operationId);
  assert.equal('observed_at' in result.weather, false);
  assert.equal((await writer.add(input)).status, 'confirmed');
  assert.equal(writes, 1);
});

test('existing captured, unavailable or malformed weather is preserved without a write', async () => {
  for (const weather of [
    { status: 'captured', temperature_f: 10 },
    { status: 'unavailable' },
    'invalid',
  ]) {
    const writer = createNationWeatherWriter({
      api: {
        async get() {
          return { ...event(), meta: { ...event().meta, weather } };
        },
        async updateEventInstance() {
          assert.fail('must not overwrite weather');
        },
      },
      authorize: async () => {},
    });
    const result = await writer.add(input);
    assert.equal(result.status, 'existing');
    assert.deepEqual(result.weather, weather);
  }
});

test('invalid temperatures, changed event scope and denied permission cannot write', async () => {
  for (const change of [
    { id: 31 },
    { orgId: 21 },
    { org: { id: 20, parentId: 99 } },
    { startDate: '2026-12-01' },
    { isPrivate: true },
    { isActive: false },
    { meta: [] },
  ]) {
    const writer = createNationWeatherWriter({
      api: {
        async get() {
          return { ...event(), ...change };
        },
        async updateEventInstance() {
          assert.fail('must not write');
        },
      },
      authorize: async () => {},
    });
    await assert.rejects(writer.add(input));
  }
  const writer = createNationWeatherWriter({
    api: {
      async get() {
        return event();
      },
      async updateEventInstance() {
        assert.fail('must not write');
      },
    },
    authorize: async () => {
      throw new Error('NATION_ACTOR_CHANGED');
    },
  });
  await assert.rejects(writer.add(input), /NATION_ACTOR_CHANGED/);
  for (const temperatureF of [-40.1, 120.1, NaN, Infinity])
    await assert.rejects(writer.add({ ...input, temperatureF }));
});

test('unknown write outcomes require read-back confirmation and never trigger a blind retry', async () => {
  let state: Record<string, unknown> = event(),
    writes = 0;
  const writer = createNationWeatherWriter({
    api: {
      async get() {
        return state;
      },
      async updateEventInstance(body) {
        writes++;
        state = { ...state, meta: body.meta };
        throw new Error('F3_API_UNAVAILABLE');
      },
    },
    authorize: async () => {},
  });
  assert.equal((await writer.add(input)).status, 'confirmed');
  assert.equal(writes, 1);
  const uncertain = createNationWeatherWriter({
    api: {
      async get() {
        return event();
      },
      async updateEventInstance() {
        throw new Error('F3_API_UNAVAILABLE');
      },
    },
    authorize: async () => {},
  });
  await assert.rejects(uncertain.add(input), /NATION_WRITE_UNCERTAIN/);
});

test('explicit corrections preserve all sibling fields and captured provider context, and replay without another write', async () => {
  const { jsonFingerprint } = await import('../../../src/shared/json-fingerprint.ts');
  const captured = {
    status: 'captured',
    source: 'nws',
    temperature_f: 10,
    observed_at: '2026-12-02T05:30:00Z',
    wind_speed_mph: 7,
  };
  let state = {
      ...event(),
      meta: { ...event().meta, weather: captured as Record<string, unknown> },
    },
    writes = 0;
  const writer = createNationWeatherWriter({
    api: {
      async get() {
        return structuredClone(state);
      },
      async updateEventInstance(body) {
        writes++;
        state = { ...state, meta: body.meta as typeof state.meta };
        return state;
      },
    },
    authorize: async () => {},
  });
  const correction = {
    ...input,
    replace: true,
    expectedWeatherFingerprint: jsonFingerprint(captured),
  };
  assert.equal((await writer.add(correction)).status, 'confirmed');
  assert.equal(state.meta.weather.temperature_f, 20.5);
  assert.equal(state.meta.weather.source, 'manual');
  assert.equal(state.meta.weather.wind_speed_mph, 7);
  assert.deepEqual(state.meta.weather.original_capture, captured);
  assert.equal((await writer.add(correction)).status, 'confirmed');
  assert.equal(writes, 1);
  const stale = {
    ...correction,
    operationId: '00000000-0000-4000-8000-000000000002',
    temperatureF: 30,
  };
  await assert.rejects(writer.add(stale), /NATION_WEATHER_CHANGED/);
  assert.equal(writes, 1);
});

test('actual F3 Nation App write authorization denials identify the API key, while validation rejection remains distinct', async () => {
  for (const status of [401, 403, 422]) {
    const writer = createNationWeatherWriter({
      api: {
        async get() {
          return event();
        },
        async updateEventInstance() {
          throw Object.assign(new Error('F3_API_UNAVAILABLE'), { status });
        },
      },
      authorize: async () => {},
    });
    await assert.rejects(
      writer.add(input),
      status === 422 ? /NATION_WRITE_REJECTED/ : /NATION_WRITE_AUTHORIZATION_DENIED/,
    );
  }
  const missingKey = createNationWeatherWriter({
    api: {
      async get() {
        return event();
      },
      async updateEventInstance() {
        throw new Error('F3_API_WRITE_UNAUTHORIZED');
      },
    },
    authorize: async () => {},
  });
  await assert.rejects(missingKey.add(input), /F3_API_WRITE_UNAUTHORIZED/);
});
