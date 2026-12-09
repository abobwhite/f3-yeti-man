import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import { createAutomaticReplyDispatcher } from '../../../src/modules/workspace-foundation/automatic-replies.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('automatic replies serialize request initiation with OFF, suppress queued triggers and preserve manual readiness', {
  timeout: 20_000,
}, async () => {
  const s = await manualDatabase();
  try {
    createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const dispatcher = createAutomaticReplyDispatcher({
      client: s.client,
      configuration: s.configuration,
    });
    let calls = 0;
    const initiate = async () => {
      calls++;
      return 'sent';
    };
    assert.deepEqual(await dispatcher.dispatch(s.context, 1, initiate), { status: 'suppressed' });
    const toggle = async (enabled: boolean) => {
      const current = await s.configuration.rawConfiguration(s.context);
      assert.ok(current);
      const input = await s.configuration.prepareConfiguration(
        s.context,
        {
          ...current,
          automaticBackblastRepliesEnabled: enabled,
          trustedF3BotUserId: enabled ? 'UBOT' : undefined,
        },
        s.slack,
      );
      return s.contexts.withAdminCommit(s.context, (session) =>
        s.configuration.persistConfiguration(s.context, input, current.revision, session),
      );
    };
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const second = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    const secondSlack = {
      users: {
        info: async (args: { user: string }) => {
          const r = await s.slack.users.info(args);
          return { ...r, user: { ...r.user, team_id: 'TTWO' } };
        },
      },
      conversations: {
        ...s.slack.conversations,
        info: async (args: { channel: string }) => {
          const r = await s.slack.conversations.info(args);
          return { ...r, channel: { ...r.channel, context_team_id: 'TTWO' } };
        },
      },
    };
    await s.configuration.confirmInitialSetup(second, s.config, secondSlack);
    await s.seasons.configureSeason(
      second,
      {
        selector: 'test',
        label: 'Test',
        timezone: 'UTC',
        startDate: '2026-11-01',
        endDate: '2026-12-31',
      },
      undefined,
      'second-season',
      'Setup',
    );
    const enabled = await toggle(true);
    assert.deepEqual(await dispatcher.dispatch(second, 1, initiate), { status: 'suppressed' });
    assert.equal(
      (await s.configuration.assertConfigured(second)).automaticBackblastRepliesEnabled,
      false,
    );
    assert.equal(
      (await s.configuration.assertConfigured(s.context)).automaticBackblastRepliesEnabled,
      true,
    );

    await assert.rejects(
      dispatcher.dispatch(s.context, 1, initiate),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    assert.equal(calls, 0);
    let requestStarted!: () => void, replyArrived!: () => void;
    const start = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    const reply = new Promise<void>((resolve) => {
      replyArrived = resolve;
    });
    const pending = dispatcher.dispatch(s.context, enabled.revision, () => {
      calls++;
      requestStarted();
      return reply.then(() => 'delivered');
    });
    await start;
    const disabled = await toggle(false);
    assert.equal(disabled.automaticBackblastRepliesEnabled, false);
    assert.deepEqual(await dispatcher.dispatch(s.context, enabled.revision, initiate), {
      status: 'suppressed',
    });
    replyArrived();
    assert.deepEqual(await pending, { status: 'initiated', response: 'delivered' });
    assert.equal(calls, 1);
    assert.equal(
      (await s.configuration.assertConfigured(s.context)).automaticBackblastRepliesEnabled,
      false,
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.trustedF3BotUserId,
      undefined,
    );
    const again = await toggle(true);
    await assert.rejects(
      dispatcher.dispatch(s.context, again.revision, async () => {
        calls++;
        throw new Error('REMOTE_TIMEOUT');
      }),
      /AUTOMATIC_REPLY_OUTCOME_UNCERTAIN/,
    );
    const rateLimit = Object.assign(new Error('RATE_LIMITED'), { retryAfter: 2 });
    await assert.rejects(
      dispatcher.dispatch(s.context, again.revision, () => Promise.reject(rateLimit)),
      (error) => error === rateLimit,
    );
    assert.equal(calls, 2);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, again.revision);
    await assert.rejects(
      dispatcher.dispatch(s.context, again.revision, () => {
        throw new Error('REMOTE_SYNC_FAILURE');
      }),
      /AUTOMATIC_REPLY_OUTCOME_UNCERTAIN/,
    );
  } finally {
    await s.harness.close();
  }
});
