import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed reports stay private, acknowledge promptly, select seasons and share the exact reviewed page once', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    end = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      automaticBackblastRepliesEnabled: false,
      seasons: [{ selector: 'test', label: 'Test', startDate: day, endDate: end }],
    },
  });
  try {
    const { db, client } = s.harness.connection;
    await eventually(
      async () => (await db.collection('regionConfigurations').countDocuments()) === 1,
    );
    const contexts = createWorkspaceContextProvider(db, client, 'ALOCAL');
    const c = await contexts.resolveWorkspaceContext({
      teamId: 'TLOCAL',
      actorUserId: 'UADMIN',
      appId: 'ALOCAL',
    });
    const config = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.ok(config);
    await s.runtime.entries.saveEntry(
      c,
      {
        reference: {
          aoId: config.aos[0].aoId,
          localDate: day,
          localStartTime: '05:30',
          timezone: 'UTC',
          paxUserIds: ['UPAX', 'UADMIN'],
        },
        temperatureF: '20',
        reason: 'Report HTTP fixture',
      },
      0,
      config.revision,
      randomUUID(),
    );
    await eventually(() => s.messages.size === 1);
    const before = s.messages.size;
    async function command(text: string, actor = 'UADMIN', channel = 'CAO') {
      const n = s.responses.length;
      const started = Date.now();
      assert.equal((await s.command(actor, channel, text)).status, 200);
      assert.ok(Date.now() - started < 3000);
      await eventually(() => s.responses.length > n);
      const result = s.responses.at(-1);
      assert.ok(result);
      assert.equal(result.response_type, 'ephemeral');
      return result;
    }
    const report = await command('leaderboard season:test');
    assert.match(String(report.text), /Yeti Man Leaderboard/);
    assert.match(String(report.text), /2 points/);
    assert.equal(s.messages.size, before);
    for (const name of ['aos', 'ao Smoke AO', 'cold', 'me'])
      assert.ok((await command(name)).blocks);
    assert.match(String((await command('me UOTHER')).text), /\/yeti me/);
    assert.match(String((await command('leaderboard season:missing')).text), /not configured/);
    const dm = await command('leaderboard', 'UADMIN', 'DAPP');
    assert.ok(!JSON.stringify(dm).includes('yeti_report_share'));
    const pageButton = (report.blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_report_share');
    assert.ok(pageButton);
    const payload = {
      channel: { id: 'CAO' },
      container: { type: 'message', channel_id: 'CAO', message_ts: '123.0001' },
      response_url: `${process.env.SLACK_API_URL}response`,
      actions: [{ ...pageButton, type: 'button' }],
    };
    assert.equal((await s.payload('block_actions', 'UOTHER', payload)).status, 200);
    await eventually(() => s.responses.some((r) => String(r.text).includes('expired')));
    assert.equal(s.messages.size, before);
    assert.equal((await s.payload('block_actions', 'UADMIN', payload)).status, 200);
    await eventually(() => s.messages.size === before + 1);
    const shared = [...s.messages.values()].find((m) => m.text.includes('Yeti Man Leaderboard'));
    assert.ok(shared);
    assert.equal(shared.channel, 'CAO');
    assert.ok(!JSON.stringify(shared.blocks).includes('yeti_report_share'));
    assert.deepEqual(
      shared.blocks,
      (report.blocks as { type: string }[]).filter((b) => b.type !== 'actions'),
    );
    assert.ok(JSON.stringify(shared.blocks).includes('<@UPAX>'));
    assert.ok(!shared.text.includes('UPAX'));
    assert.ok(!shared.text.toLowerCase().includes('patch'));
    assert.equal((await s.payload('block_actions', 'UADMIN', payload)).status, 200);
    await eventually(() =>
      s.responses.some((r) => String(r.text) === 'This report page was shared.'),
    );
    assert.equal(s.messages.size, before + 1);
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ type: 'report-share' }),
      1,
    );
    await s.runtime.entries.saveEntry(
      c,
      {
        reference: {
          aoId: config.aos[0].aoId,
          localDate: day,
          localStartTime: '06:30',
          timezone: 'UTC',
          paxUserIds: Array.from({ length: 25 }, (_, i) => `UTEST${i}`),
        },
        temperatureF: '20',
        reason: 'Show All HTTP fixture',
      },
      0,
      config.revision,
      randomUUID(),
    );
    // The fixture entry posts its summary asynchronously; settle it before counting shared reports.
    await eventually(() => s.messages.size === before + 2);
    const top = await command('leaderboard');
    const expand = (top.blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_report_expand');
    assert.ok(expand);
    const responseCount = s.responses.length;
    assert.equal(
      (
        await s.payload('block_actions', 'UADMIN', {
          ...payload,
          actions: [{ ...expand, type: 'button' }],
        })
      ).status,
      200,
    );
    await eventually(() => s.responses.length > responseCount);
    const all = s.responses.at(-1);
    assert.ok(all);
    assert.match(String(all.text), /All 27 PAX/);
    assert.ok(JSON.stringify(all.blocks).includes('<@UTEST24>'));
    assert.ok(!JSON.stringify(all.blocks).includes('Show All'));
    // Shared Show All creates a fresh private report for another eligible local viewer.
    const publicBefore = s.messages.size;
    const topShare = (top.blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_report_share');
    assert.ok(topShare);
    await s.payload('block_actions', 'UADMIN', {
      ...payload,
      actions: [{ ...topShare, type: 'button' }],
    });
    await eventually(() =>
      [...s.messages.values()].some((m) =>
        JSON.stringify(m.blocks).includes('yeti_report_public_expand'),
      ),
    );
    const publicTop = [...s.messages.values()].find((m) =>
      JSON.stringify(m.blocks).includes('yeti_report_public_expand'),
    );
    assert.ok(publicTop);
    const publicExpand = (
      publicTop.blocks as { elements?: { action_id: string; value: string }[] }[]
    )
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_report_public_expand');
    assert.ok(publicExpand);
    await eventually(
      async () =>
        (await db
          .collection('operationalJobs')
          .countDocuments({ type: 'report-share', status: 'succeeded' })) === 2,
    );
    const sharedBody = JSON.stringify(publicTop.blocks),
      responseBefore = s.responses.length;
    await s.payload('block_actions', 'UOTHER', {
      ...payload,
      container: { type: 'message', channel_id: publicTop.channel, message_ts: publicTop.ts },
      channel: { id: publicTop.channel },
      actions: [{ ...publicExpand, type: 'button' }],
    });
    await eventually(() => s.responses.length > responseBefore);
    const viewer = s.responses.at(-1);
    assert.ok(viewer);
    assert.equal(viewer.response_type, 'ephemeral');
    assert.equal(viewer.replace_original, false);
    assert.match(String(viewer.text), /All 27 PAX/);
    assert.equal(JSON.stringify(publicTop.blocks), sharedBody);
    assert.equal(s.messages.size, publicBefore + 1);
  } finally {
    await s.close();
  }
});
