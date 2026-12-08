import assert from 'node:assert/strict';
import test from 'node:test';
import { createNationIdentities } from '../../../src/modules/f3-ingestion/identities.ts';

const users = [
  { id: 'UONE', team_id: 'TONE', deleted: false, is_bot: false },
  { id: 'UTWO', team_id: 'TONE', deleted: false, is_bot: false },
  { id: 'UFOREIGN', team_id: 'TTWO', deleted: false },
  { id: 'UBOT', team_id: 'TONE', is_bot: true },
];
test('identity resolution uses exact tenant-scoped numeric links, preserves historical inactive identities and rejects ambiguous links', async () => {
  let calls = 0;
  const slack = {
    users: {
      async list() {
        return { ok: true, members: users, response_metadata: { next_cursor: '' } };
      },
      async info({ user }: { user: string }) {
        return { ok: true, user: users.find((u) => u.id === user) };
      },
    },
  };
  const api = {
    async get(path: string) {
      calls++;
      return { userId: path.endsWith('UONE') ? 1 : 2 };
    },
  };
  const resolver = createNationIdentities(api);
  assert.deepEqual(
    await resolver.resolve(
      'TONE',
      [
        { f3UserId: 1, label: 'Wrong name', isQ: true },
        { f3UserId: 9, label: null, isQ: false },
      ],
      [],
      slack,
    ),
    [{ f3UserId: 1, userId: 'UONE', isQ: true }],
  );
  await resolver.resolve('TONE', [{ f3UserId: 2, label: null, isQ: false }], [], slack);
  assert.equal(calls, 2);
  assert.deepEqual(
    await resolver.resolve(
      'TONE',
      [{ f3UserId: 3, label: null, isQ: false }],
      [{ f3UserId: 3, userId: 'UOLD', isQ: true }],
      slack,
    ),
    [{ f3UserId: 3, userId: 'UOLD', isQ: false }],
  );
  const ambiguous = createNationIdentities({
    async get() {
      return { userId: 1 };
    },
  });
  await assert.rejects(
    () => ambiguous.resolve('TONE', [{ f3UserId: 1, label: null, isQ: false }], [], slack),
    /AMBIGUOUS/,
  );
  await assert.rejects(
    () =>
      createNationIdentities(api).resolve('TONE', [], [], {
        users: {
          ...slack.users,
          async list() {
            return { ok: false };
          },
        },
      }),
    /ROSTER/,
  );
});
