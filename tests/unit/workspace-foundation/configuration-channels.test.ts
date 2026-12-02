import assert from 'node:assert/strict';
import test from 'node:test';
import type { ChannelClient } from '../../../src/modules/workspace-foundation/channels.ts';
import { createConfigurationProvider } from '../../../src/modules/workspace-foundation/configuration.ts';
import { wizardError } from '../../../src/modules/workspace-foundation/configuration-wizard/errors.ts';
import { configurationRuntimeFixture } from '../../fixtures/configuration-runtime.ts';
import { fixtureDirectory } from '../../fixtures/f3-directory.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

async function fixture() {
  const f = await configurationRuntimeFixture();
  const input = manualFixture().config;
  const missing = new Set<string>();
  const client: ChannelClient = {
    users: {
      info: async ({ user }) => ({ ok: true, user: { id: user, team_id: 'TONE', deleted: false } }),
    },
    conversations: {
      info: async ({ channel }) => ({
        ok: true,
        channel: {
          id: channel,
          name: channel === 'CAO' ? 'park' : 'school',
          context_team_id: 'TONE',
          is_channel: true,
          is_private: false,
          is_ext_shared: false,
          is_pending_ext_shared: false,
          is_shared: false,
          is_member: !missing.has(channel),
        },
      }),
      members: async () => ({ ok: true, members: ['UADMIN'] }),
    },
  };
  const directory = fixtureDirectory(input);
  const configuration = createConfigurationProvider(
    f.db as never,
    f.contexts,
    () => new Date(),
    directory,
  );
  return { ...f, input, missing, client, configuration, directory };
}
test('admin-selected public channels need no AO naming prefix', async () => {
  const f = await fixture();
  const result = await f.configuration.prepareConfiguration(f.context, f.input, f.client);
  assert.deepEqual(
    result.aos.map((a) => a.channelId),
    ['CAO', 'COTHER'],
  );
});
test('setup invitation guidance lists every missing channel and excludes channels already joined', async () => {
  const f = await fixture();
  f.missing.add('CAO');
  f.missing.add('COTHER');
  const check = async () => {
    try {
      await f.configuration.prepareConfiguration(f.context, f.input, f.client);
      assert.fail('Missing app must block configuration');
    } catch (error) {
      return wizardError(error) ?? '';
    }
  };
  let notice = await check();
  assert.match(notice, /#park \(CAO\)/);
  assert.match(notice, /#school \(COTHER\)/);
  f.missing.delete('CAO');
  notice = await check();
  assert.equal(notice.includes('#park'), false);
  assert.match(notice, /#school/);
  f.missing.clear();
  await assert.doesNotReject(f.configuration.prepareConfiguration(f.context, f.input, f.client));
});
test('private and foreign channels stay invalid and are not reported as invite targets', async () => {
  const f = await fixture();
  const original = f.client.conversations.info;
  for (const overrides of [
    { is_private: true },
    { context_team_id: 'TOTHER' },
    { is_ext_shared: true },
    { is_archived: true },
  ]) {
    f.client.conversations.info = async (args) => {
      const r = await original(args);
      return { ...r, channel: { ...r.channel, ...overrides, is_member: false } };
    };
    await assert.rejects(
      f.configuration.prepareConfiguration(f.context, f.input, f.client),
      (e) => e instanceof Error && !(wizardError(e) ?? '').includes('#park'),
    );
  }
});

test('Slack not_in_channel responses retain the selected IDs without leaking transport details', async () => {
  const f = await fixture();
  f.client.conversations.info = async () => {
    throw Object.assign(new Error('sensitive transport detail'), {
      data: { error: 'not_in_channel' },
    });
  };
  await assert.rejects(
    f.configuration.prepareConfiguration(f.context, f.input, f.client),
    (error) => {
      const notice = wizardError(error) ?? '';
      assert.match(notice, /CAO/);
      assert.match(notice, /COTHER/);
      assert.equal(notice.includes('sensitive'), false);
      assert.equal(notice.includes('Invite Yeti Man'), false);
      return true;
    },
  );
  f.client.conversations.info = async () => {
    throw new Error('NETWORK');
  };
  await assert.rejects(
    f.configuration.prepareConfiguration(f.context, f.input, f.client),
    /NETWORK/,
  );
});

test('other invalid channels do not hide verified invitation targets later in the list', async () => {
  const f = await fixture();
  f.input.aos.splice(1, 0, {
    ...f.input.aos[0],
    aoId: crypto.randomUUID(),
    f3NationAoId: 22,
    channelId: 'CINVALID',
  });
  f.directory.set(f.input);
  f.missing.add('CAO');
  f.missing.add('COTHER');
  const original = f.client.conversations.info;
  f.client.conversations.info = async (args) => {
    const r = await original(args);
    return args.channel === 'CINVALID' ? { ...r, channel: { ...r.channel, is_private: true } } : r;
  };
  await assert.rejects(
    f.configuration.prepareConfiguration(f.context, f.input, f.client),
    (error) => {
      const notice = wizardError(error) ?? '';
      assert.match(notice, /#park/);
      assert.match(notice, /#school/);
      assert.match(notice, /Check these selected channels: CINVALID/);
      return true;
    },
  );
});

test('an omitted app-membership flag produces access guidance rather than claiming an invite is needed', async () => {
  const f = await fixture();
  const original = f.client.conversations.info;
  f.client.conversations.info = async (args) => {
    const r = await original(args);
    return { ...r, channel: { ...r.channel, is_member: undefined } };
  };
  await assert.rejects(
    f.configuration.prepareConfiguration(f.context, f.input, f.client),
    (error) => {
      const notice = wizardError(error) ?? '';
      assert.match(notice, /CAO/);
      assert.match(notice, /COTHER/);
      assert.equal(notice.includes('Invite Yeti Man'), false);
      return true;
    },
  );
});
