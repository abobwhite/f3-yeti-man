import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveNationWeatherActor } from '../../../src/modules/workspace-foundation/f3-nation/weather-permission.ts';

const actor = { teamId: 'TONE', userId: 'UONE' };
test('eligible members resolve an exact F3 Nation App identity for attribution without requiring personal editor roles', async () => {
  const api = {
    async get(path: string, _query: unknown, authenticated: boolean) {
      assert.equal(path, '/v1/slack/user/TONE/UONE');
      assert.equal(authenticated, true);
      return { userId: 7 };
    },
  };
  assert.equal(await resolveNationWeatherActor(api, actor), 7);
});
test('missing identity, malformed response, denied lookup and unavailable API remain distinct', async () => {
  for (const [response, expected] of [
    [{ userId: null }, 'NATION_ACTOR_NOT_LINKED'],
    [{ userId: '7' }, 'NATION_IDENTITY_INVALID_RESPONSE'],
    [{ other: 7 }, 'NATION_IDENTITY_INVALID_RESPONSE'],
  ] as const) {
    await assert.rejects(
      resolveNationWeatherActor(
        {
          async get() {
            return response;
          },
        },
        actor,
      ),
      new RegExp(expected),
    );
  }
  for (const [status, expected] of [
    [404, 'NATION_ACTOR_NOT_LINKED'],
    [401, 'NATION_IDENTITY_LOOKUP_DENIED'],
    [403, 'NATION_IDENTITY_LOOKUP_DENIED'],
    [503, 'NATION_IDENTITY_LOOKUP_FAILED'],
  ] as const) {
    await assert.rejects(
      resolveNationWeatherActor(
        {
          async get() {
            throw Object.assign(new Error('private upstream response'), { status });
          },
        },
        actor,
      ),
      new RegExp(expected),
    );
  }
  await assert.rejects(
    resolveNationWeatherActor(
      {
        async get() {
          throw new Error('private timeout');
        },
      },
      actor,
    ),
    /NATION_IDENTITY_LOOKUP_FAILED/,
  );
});

test('identity rate limits and invalid transport payloads preserve actionable error categories', async () => {
  for (const [code, expected] of [
    ['F3_API_RATE_LIMITED', 'F3_API_RATE_LIMITED'],
    ['F3_API_INVALID_RESPONSE', 'NATION_IDENTITY_INVALID_RESPONSE'],
  ]) {
    await assert.rejects(
      resolveNationWeatherActor(
        {
          async get() {
            throw new Error(code);
          },
        },
        actor,
      ),
      new RegExp(expected),
    );
  }
});
