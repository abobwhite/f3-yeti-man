import assert from 'node:assert/strict';
import test from 'node:test';
import type { App } from '@slack/bolt';
import type { CompetitionReports } from '../../../src/modules/reporting/reports.ts';
import { registerReportRuntime } from '../../../src/modules/reporting/runtime.ts';
import type { createReportSharing } from '../../../src/modules/reporting/share.ts';
import type { WorkspaceContext } from '../../../src/modules/workspace-foundation/context.ts';

function fixture() {
  type Handler = (args: {
    ack(): Promise<void>;
    body: unknown;
    respond(message: unknown): Promise<void>;
  }) => Promise<void>;
  const handlers = new Map<string, Handler>();
  let authorized = true,
    ready = true,
    creates = 0,
    gets = 0;
  const c = { teamId: 'TONE', actorUserId: 'UA' } as WorkspaceContext;
  const responses: unknown[] = [];
  const app = {
    action: (name: string, handler: Handler) => handlers.set(name, handler),
  } as unknown as App;
  const reports = {
    create: async () => {
      creates++;
      throw new Error('REPORT_SEASON_UNKNOWN');
    },
    get: async () => {
      gets++;
      throw new Error('REPORT_REFRESH_REQUIRED');
    },
    refresh: async () => {
      gets++;
      throw new Error('REPORT_REFRESH_REQUIRED');
    },
  } as unknown as CompetitionReports;
  const sharing = {
    request: async () => {
      throw new Error('REPORT_REFRESH_REQUIRED');
    },
  } as unknown as ReturnType<typeof createReportSharing>;
  const runtime = registerReportRuntime({
    app,
    reports,
    sharing,
    resolve: async () => c,
    authorize: async () => {
      if (!authorized) throw new Error('ACCESS_DENIED');
    },
    assertReady: async () => {
      if (!ready) throw new Error('SETUP_REQUIRED:season');
    },
  });
  const respond = async (message: unknown) => {
    responses.push(message);
  };
  return {
    runtime,
    handlers,
    c,
    responses,
    respond,
    creates: () => creates,
    gets: () => gets,
    revoke() {
      authorized = false;
    },
    unready() {
      ready = false;
    },
  };
}
test('report routing ignores other commands, handles malformed selectors privately and enforces setup', async () => {
  const s = fixture();
  assert.equal(await s.runtime.command(s.c, 'log', 'CAO', s.respond), false);
  assert.equal(s.creates(), 0);
  assert.equal(await s.runtime.command(s.c, 'me UOTHER', 'CAO', s.respond), true);
  assert.equal(s.creates(), 0);
  assert.match(JSON.stringify(s.responses), /\/yeti me/);
  s.revoke();
  assert.equal(await s.runtime.command(s.c, 'leaderboard', 'DAPP', s.respond), true);
  assert.equal(s.creates(), 1);
  assert.match(JSON.stringify(s.responses), /not configured/);
  s.unready();
  await s.runtime.command(s.c, 'leaderboard', 'CAO', s.respond);
  assert.equal(s.creates(), 1);
  assert.match(JSON.stringify(s.responses), /finish setup/);
});
test('report actions acknowledge before reading and reject malformed, expired or unauthorized page actions privately', async () => {
  const s = fixture();
  const body = {
    type: 'block_actions',
    team: { id: 'TONE' },
    user: { id: 'UA' },
    actions: [{ value: '00000000-0000-4000-8000-000000000001' }],
  };
  for (const name of ['yeti_report_page', 'yeti_report_refresh', 'yeti_report_share']) {
    let acked = false;
    const handler = s.handlers.get(name);
    assert.ok(handler);
    await handler({
      ack: async () => {
        acked = true;
        assert.equal(s.responses.length, 0);
      },
      body,
      respond: async (m) => {
        assert.equal(acked, true);
        s.responses.push(m);
      },
    });
    assert.equal((s.responses[0] as { response_type: string }).response_type, 'ephemeral');
    s.responses.length = 0;
  }
  const gets = s.gets();
  await s.handlers.get('yeti_report_page')?.({ ack: async () => {}, body: {}, respond: s.respond });
  assert.equal(s.gets(), gets);
  let acked = false;
  await s.handlers.get('yeti_report_entry_link')?.({
    ack: async () => {
      acked = true;
    },
    body: {},
    respond: s.respond,
  });
  assert.equal(acked, true);
});
