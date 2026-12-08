import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelClient } from '../../../src/modules/workspace-foundation/channels.ts';
import { validateSetup } from '../../../src/modules/workspace-foundation/configuration.ts';
import { defaultDownrangeChannel } from '../../../src/modules/workspace-foundation/downrange-channel.ts';
import { configurationRuntimeFixture } from '../../fixtures/configuration-runtime.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

function client(pages: unknown[], overrides: Record<string, unknown> = {}) {
  let calls = 0;
  const value: ChannelClient = {
    users: {
      info: async ({ user }) => ({
        ok: true,
        user: { id: user, team_id: 'TONE', deleted: false, is_bot: false, is_app_user: false },
      }),
    },
    conversations: {
      list: async (args) => {
        assert.equal(args.types, 'public_channel');
        assert.equal(args.exclude_archived, true);
        assert.equal(args.limit, 200);
        if (calls) assert.equal(args.cursor, `page${calls}`);
        return pages[calls++];
      },
      info: async ({ channel }) => ({
        ok: true,
        channel: {
          id: channel,
          name: 'downrange',
          context_team_id: 'TONE',
          is_channel: true,
          is_private: false,
          is_ext_shared: false,
          is_shared: false,
          is_pending_ext_shared: false,
          is_member: true,
          ...overrides,
        },
      }),
      members: async () => ({ ok: true, members: ['UADMIN'] }),
    },
  };
  return { value, calls: () => calls };
}
const listed = { ok: true, channels: [{ id: 'CDOWN', name: 'downrange' }] };

test('default discovery is exact-name, bounded, paginated and verifies the current workspace and actor', async () => {
  const { context } = await configurationRuntimeFixture();
  const c = client([
    {
      ok: true,
      channels: [{ id: 'COTHER', name: 'downrange-other' }],
      response_metadata: { next_cursor: 'page1' },
    },
    listed,
  ]);
  assert.equal(await defaultDownrangeChannel(context, c.value, async () => {}), 'CDOWN');
  assert.equal(c.calls(), 2);
  const excluded = client([listed]);
  assert.equal(
    await defaultDownrangeChannel(context, excluded.value, async () => {}, ['CDOWN']),
    null,
  );
  assert.equal(
    await defaultDownrangeChannel(
      context,
      client([{ ok: true, channels: [] }]).value,
      async () => {},
    ),
    null,
  );
  await assert.rejects(
    defaultDownrangeChannel({ ...context }, c.value, async () => {}),
    /foundation-validated/,
  );
});

test('unsupported, ambiguous and inaccessible defaults fail soft without inventing or joining a channel', async () => {
  const { context } = await configurationRuntimeFixture();
  for (const change of [
    { context_team_id: 'TOTHER' },
    { is_private: true },
    { is_shared: true },
    { is_ext_shared: true },
    { is_pending_ext_shared: true },
    { is_org_shared: true },
    { is_member: false },
    { is_archived: true },
    { is_frozen: true },
    { is_read_only: true },
    { name: 'renamed' },
  ])
    assert.equal(
      await defaultDownrangeChannel(context, client([listed], change).value, async () => {}),
      null,
    );
  for (const page of [
    { ok: false },
    { ok: true },
    { ok: true, channels: [{ id: 'bad', name: 'downrange' }] },
    {
      ok: true,
      channels: [
        { id: 'CDOWN', name: 'downrange' },
        { id: 'CDUP', name: 'downrange' },
      ],
    },
  ])
    assert.equal(
      await defaultDownrangeChannel(context, client([page]).value, async () => {}),
      null,
    );
  const inaccessible = client([listed]);
  inaccessible.value.conversations.members = async () => ({ ok: true, members: [] });
  assert.equal(await defaultDownrangeChannel(context, inaccessible.value, async () => {}), null);
  const failed = client([]);
  failed.value.conversations.list = async () => {
    throw new Error('private upstream details');
  };
  assert.equal(await defaultDownrangeChannel(context, failed.value, async () => {}), null);
  delete failed.value.conversations.list;
  assert.equal(await defaultDownrangeChannel(context, failed.value, async () => {}), null);
});

test('default discovery stops at its page bound and rejects cursor cycles', async () => {
  const { context } = await configurationRuntimeFixture();
  const c = client(
    Array.from({ length: 10 }, (_, i) => ({
      ok: true,
      channels: [],
      response_metadata: { next_cursor: `page${i + 1}` },
    })),
  );
  assert.equal(await defaultDownrangeChannel(context, c.value, async () => {}), null);
  assert.equal(c.calls(), 10);
  const repeated = client([
    { ok: true, channels: [], response_metadata: { next_cursor: 'page1' } },
    { ok: true, channels: [], response_metadata: { next_cursor: 'page1' } },
  ]);
  assert.equal(await defaultDownrangeChannel(context, repeated.value, async () => {}), null);
  assert.equal(repeated.calls(), 2);
});

test('downrange is optional, explicit null persists, and AO overlap or malformed channel choices are rejected', () => {
  const { config } = manualFixture();
  assert.equal(validateSetup(config).downrangeChannelId, undefined);
  assert.equal(validateSetup({ ...config, downrangeChannelId: null }).downrangeChannelId, null);
  assert.equal(
    validateSetup({ ...config, downrangeChannelId: 'CDOWN' }).downrangeChannelId,
    'CDOWN',
  );
  assert.throws(
    () => validateSetup({ ...config, downrangeChannelId: config.aos[0].channelId }),
    /DOWNRANGE_CHANNEL_IS_AO/,
  );
  assert.throws(() => validateSetup({ ...config, downrangeChannelId: 'not a channel' }));
});

test('default discovery also bounds actor-membership pagination and rejects repeated member cursors', async () => {
  const { context } = await configurationRuntimeFixture();
  const c = client([listed]);
  let memberPages = 0;
  c.value.conversations.members = async () => ({
    ok: true,
    members: [],
    response_metadata: { next_cursor: `member${++memberPages}` },
  });
  assert.equal(await defaultDownrangeChannel(context, c.value, async () => {}), null);
  assert.equal(memberPages, 10);
  const cycle = client([listed]);
  memberPages = 0;
  cycle.value.conversations.members = async () => {
    memberPages++;
    return { ok: true, members: [], response_metadata: { next_cursor: 'same' } };
  };
  assert.equal(await defaultDownrangeChannel(context, cycle.value, async () => {}), null);
  assert.equal(memberPages, 2);
});
