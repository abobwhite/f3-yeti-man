import { createMessageViews } from '../../src/modules/entry-capture/message-views.ts';
import {
  createNationEditRepository,
  provisionNationEditIndexes,
} from '../../src/modules/entry-capture/nation-edit-repository.ts';
import { createNationEdits } from '../../src/modules/entry-capture/nation-edits.ts';
import type { NationTarget } from '../../src/modules/entry-capture/nation-target.ts';
import { createNationEntryProvider } from '../../src/modules/entry-ledger/nation-entries.ts';
import type { IngestionSlack } from '../../src/modules/f3-ingestion/automatic-capture.ts';
import {
  createSourceInbox,
  provisionIngestionIndexes,
} from '../../src/modules/f3-ingestion/inbox.ts';
import { createManualNationWorkouts } from '../../src/modules/f3-ingestion/manual-workouts.ts';
import { resolveNationWeatherActor } from '../../src/modules/workspace-foundation/f3-nation/weather-permission.ts';
import {
  createNationWeatherWriter,
  type WeatherWriteBody,
} from '../../src/modules/workspace-foundation/f3-nation/weather-write.ts';
import { requireMember } from '../../src/modules/workspace-foundation/members.ts';
import { manualDatabase } from './manual-database.ts';

export async function nationEditFixture(
  authorizeBackfill?: Parameters<typeof createManualNationWorkouts>[0]['authorizeBackfill'],
) {
  const f = await manualDatabase();
  await provisionNationEditIndexes(f.db);
  await provisionIngestionIndexes(f.db);
  await f.db
    .collection('regionConfigurations')
    .updateOne({}, { $set: { trustedF3BotUserId: 'UF3' } });
  let clock = f.now,
    writes = 0;
  const now = () => clock;
  const controls = {
    failReads: false,
    loseResponse: false,
    localActive: true,
    attendanceComplete: true,
    writeDeniedStatus: undefined as number | undefined,
    afterWrite: undefined as (() => Promise<void>) | undefined,
  };
  const ts = '1795400000.000001';
  const detail = {
    id: 30,
    orgId: 20,
    startDate: '2026-11-23',
    startTime: '0530',
    isActive: true,
    isPrivate: false,
    backblastTs: Number(ts),
    org: { id: 20, parentId: 10, name: 'Test AO' },
    paxCount: 1,
    fngCount: 0,
    slackChannels: { backblast: { channelId: 'CAO' } },
    meta: {
      custom: { nested: ['keep', 2] },
      downrange_posts: [{ channel: 'CDR', ts: '1.1' }],
    } as Record<string, unknown>,
  };
  const api = {
    async get(path: string) {
      if (controls.failReads) throw new Error('F3_API_UNAVAILABLE');
      if (path.startsWith('/v1/slack/user/'))
        return { userId: path.endsWith('/UPAX') ? 1 : path.endsWith('/UOTHER') ? 2 : 7 };
      if (path.startsWith('/v1/user/'))
        return {
          user: { id: 7, roles: [] },
        };
      if (path.startsWith('/v1/org/id/')) return { org: { id: 10, parentId: null } };
      if (path.includes('/attendance/'))
        return {
          attendance: controls.attendanceComplete
            ? [
                {
                  userId: 1,
                  eventInstanceId: 30,
                  isPlanned: false,
                  user: { id: 1, f3Name: 'Names are not identity' },
                  attendanceType: 'q',
                },
              ]
            : [],
        };
      if (path === '/v1/event-instance')
        return { eventInstances: [structuredClone(detail)], totalCount: 1 };
      return structuredClone(detail);
    },
    async updateEventInstance(body: WeatherWriteBody) {
      writes++;
      if (controls.writeDeniedStatus)
        throw Object.assign(new Error('F3_API_UNAVAILABLE'), {
          status: controls.writeDeniedStatus,
        });
      detail.meta = structuredClone(body.meta);
      await controls.afterWrite?.();
      if (controls.loseResponse) throw new Error('F3_API_UNAVAILABLE');
      return structuredClone(detail);
    },
  };
  const slack: IngestionSlack = {
    ...f.slack,
    users: {
      async info({ user }) {
        if (user === 'UF3')
          return {
            ok: true,
            user: {
              id: user,
              team_id: 'TONE',
              is_bot: true,
              deleted: false,
              profile: { bot_id: 'BF3' },
            },
          };
        const result = await f.slack.users.info({ user });
        if (!controls.localActive && user === 'UADMIN' && result.user) result.user.deleted = true;
        return result;
      },
      async list() {
        return {
          ok: true,
          members: ['UADMIN', 'UPAX', 'UOTHER'].map((id) => ({
            id,
            team_id: 'TONE',
            deleted: false,
            is_bot: false,
          })),
          response_metadata: { next_cursor: '' },
        };
      },
    },
    async message() {
      return {
        ts,
        bot_id: 'BF3',
        metadata: { event_type: 'backblast' },
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: '*Backblast! Test AO*\n*DATE*: 2026-11-23\n*AO*: Test AO',
            },
          },
          {
            type: 'actions',
            elements: [
              { type: 'button', action_id: 'edit-backblast', value: '{"event_instance_id":30}' },
            ],
          },
        ],
      };
    },
  };
  const inbox = createSourceInbox(f.db, f.client, now);
  await inbox.receive(
    f.context,
    {
      teamId: 'TONE',
      eventId: 'EvSOURCE',
      channelId: 'CAO',
      messageTs: ts,
      order: '00001795400000000001',
      deleted: false,
    },
    1,
  );
  const authorizeLocal = async (c: typeof f.context) => {
    await requireMember(c, c.actorUserId, slack, f.contexts.assertActive);
  };
  const ledger = createNationEntryProvider({
    db: f.db,
    client: f.client,
    manual: true,
    now,
    foundation: {
      ...f.contexts,
      ...f.configuration,
      readManualConfiguration: f.configuration.assertConfigured,
      authorizeManual: authorizeLocal,
    },
  });
  const views = createMessageViews(f.db),
    repository = createNationEditRepository(f.db, now);
  const workouts = createManualNationWorkouts({
    api,
    directory: f.directory,
    configuration: f.configuration,
    entries: f.entries,
    views,
    inbox,
    assertActive: f.contexts.assertActive,
    slack: async () => slack,
    begin: ledger.begin,
    authorizeBackfill,
    now,
  });
  const resolveNationActor = (c: typeof f.context) =>
    resolveNationWeatherActor(api, { teamId: c.teamId, userId: c.actorUserId });
  const writer = createNationWeatherWriter({
    api,
    now,
    authorize: async (input) => {
      if ((await resolveNationActor(f.context)) !== input.actor.nationUserId)
        throw new Error('NATION_ACTOR_CHANGED');
    },
  });
  const editOptions = {
    repository,
    workouts,
    ledger,
    writer,
    resolve: (teamId, actorUserId) =>
      f.contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: 'AAPP' }),
    authorizeLocal,
    assertActive: f.contexts.assertActive,
    resolveNationActor,
    now,
  };
  const edits = createNationEdits(editOptions);
  const target: NationTarget = { kind: 'source', channelId: 'CAO', messageTs: ts, version: 1 };
  return {
    ...f,
    api,
    slack,
    now,
    controls,
    detail,
    inbox,
    views,
    repository,
    workouts,
    ledger,
    writer,
    edits,
    editOptions,
    target,
    writes: () => writes,
    tick(ms: number) {
      clock = new Date(clock.getTime() + ms);
      f.advance(ms);
    },
  };
}
