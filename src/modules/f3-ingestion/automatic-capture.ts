import { z } from 'zod';
import type { createNationCapture } from '../entry-capture/nation-capture.ts';
import { type ChannelClient, requirePublicLocalChannel } from '../workspace-foundation/channels.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { NationBackblastRoute } from '../workspace-foundation/f3-nation/backblast-route.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { workspaceNationClient } from '../workspace-foundation/f3-nation/client.ts';
import type { F3Directory } from '../workspace-foundation/f3-nation/directory.ts';
import { createNationIdentities, type IdentitySlack } from './identities.ts';
import type { createSourceInbox, SourceRow } from './inbox.ts';
import { createOfficialSource } from './official-source.ts';
import { normalizeMessageEvent, parseBackblast, trustedBotSchema } from './source.ts';
export type IngestionSlack = ChannelClient &
  IdentitySlack & { message(channelId: string, messageTs: string): Promise<unknown> };
export function createAutomaticIngestion(options: {
  appId: string;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'resolveAutomationContext' | 'assertActive'
  >;
  configuration: Pick<
    ReturnType<typeof createConfigurationProvider>,
    'readIngestionConfiguration' | 'assertConfigured'
  >;
  inbox: ReturnType<typeof createSourceInbox>;
  capture: ReturnType<typeof createNationCapture>;
  api: F3NationClient;
  directory: F3Directory;
  slack(context: WorkspaceContext): Promise<IngestionSlack>;
  result?(
    context: WorkspaceContext,
    row: SourceRow & { backblastRoute?: NationBackblastRoute; weatherMissing?: boolean },
    code: string,
    entryId?: string,
  ): Promise<void>;
  now?: () => Date;
}) {
  const identities = createNationIdentities(options.api);
  return {
    /** Signed HTTP ingress awaits only durable local writes, never Slack/F3 Nation App requests. */
    async receive(raw: unknown) {
      const event = normalizeMessageEvent(raw, options.appId);
      if (!event) return;
      let context: WorkspaceContext,
        config: Awaited<ReturnType<typeof options.configuration.readIngestionConfiguration>>;
      try {
        context = await options.contexts.resolveAutomationContext(event.teamId);
        config = await options.configuration.readIngestionConfiguration(context);
      } catch (error) {
        if (
          error instanceof Error &&
          ['AUTOMATIC_CAPTURE_DISABLED', 'AUTOMATIC_INSTALLATION_UNAVAILABLE'].includes(
            error.message,
          )
        )
          return;
        throw error;
      }
      if (event.claimedUserId && event.claimedUserId !== config.trustedF3BotUserId) return;
      await options.inbox.receive(context, event, config.revision);
    },
    async runOnce() {
      const row = await options.inbox.claim();
      if (!row) return;
      let context: WorkspaceContext;
      try {
        context = await options.contexts.resolveAutomationContext(row.teamId);
      } catch (error) {
        if (error instanceof Error && error.message === 'AUTOMATIC_INSTALLATION_UNAVAILABLE') {
          await options.inbox.suppress(row, error.message);
          return;
        }
        throw error;
      }
      if (context.regionId !== row.regionId) {
        await options.inbox.suppress(row, 'SOURCE_TENANT_MAPPING_CHANGED');
        return;
      }
      const heartbeat = setInterval(() => {
        void options.inbox.renew(context, row).catch(() => {});
      }, 30000);
      heartbeat.unref();
      let sourceVerified = false;
      try {
        const api = await workspaceNationClient(options.api, context);
        const official = createOfficialSource(api, options.directory, options.now);
        const persisted = await options.configuration.readIngestionConfiguration(context);
        const config = await options.configuration.assertConfigured(context, persisted.revision);
        // Check current official catalog/readiness outside the transaction. Commit rechecks the exact persisted revision.
        const slack = await options.slack(context);
        await requirePublicLocalChannel(
          context,
          row.channelId,
          slack,
          options.contexts.assertActive,
        );
        const trustedUserId = config.trustedF3BotUserId;
        if (!trustedUserId) throw new Error('AUTOMATIC_CAPTURE_DISABLED');
        const trusted = await slack.users.info({ user: trustedUserId });
        const identity = trustedBotSchema.safeParse(trusted);
        if (!identity.success) throw new Error('TRUSTED_BOT_UNAVAILABLE');
        const rawMessage = await slack.message(row.channelId, row.messageTs);
        const message = z
          .object({
            ts: z.literal(row.messageTs),
            user: z.string().optional(),
            bot_id: z.string(),
            thread_ts: z.string().optional(),
          })
          .safeParse(rawMessage);
        if (
          !message.success ||
          identity.data.user.id !== config.trustedF3BotUserId ||
          identity.data.user.team_id !== context.teamId ||
          identity.data.user.id === context.actorUserId ||
          message.data.bot_id !== identity.data.user.profile.bot_id ||
          (message.data.user && message.data.user !== identity.data.user.id) ||
          (message.data.thread_ts && message.data.thread_ts !== row.messageTs)
        ) {
          await options.inbox.finish(context, row, 'ignored', 'UNTRUSTED_SOURCE', 0);
          return;
        }
        sourceVerified = true;
        const parsed = parseBackblast(rawMessage);
        if (!parsed) {
          await options.inbox.finish(context, row, 'ignored', 'UNSUPPORTED_MESSAGE', 0);
          return;
        }
        const match = await official.resolve(
          config,
          row,
          parsed,
          (id) => options.capture.beginNationRead(context, id),
          context,
        );
        const { candidate, read } = match;
        const routedSource = {
          ...row,
          ...(match.backblastRoute ? { backblastRoute: match.backblastRoute } : {}),
        };
        if (candidate.weather.status !== 'available') {
          await options.result?.(
            context,
            { ...routedSource, weatherMissing: candidate.weather.reason === 'MISSING' },
            'WEATHER_REVIEW',
            read.entryId,
          );
          await options.inbox.finish(
            context,
            row,
            'review',
            'WEATHER_REVIEW',
            300000,
            candidate.eventInstanceId,
            read.entryId,
          );
          return;
        }
        const local = await identities.resolve(
          context.teamId,
          candidate.attendees,
          read.identities,
          slack,
          context,
        );
        const result = await options.capture.acceptNationFacts(
          context,
          {
            trustedBotUserId: config.trustedF3BotUserId,
            ...(match.backblastRoute ? { backblastRoute: match.backblastRoute } : {}),
            eventInstanceId: candidate.eventInstanceId,
            regionId: match.regionId,
            aoId: match.aoId,
            aoName: match.aoName,
            localDate: candidate.localDate,
            localStartTime: candidate.localStartTime,
            timezone: match.timezone,
            source: { channelId: row.channelId, messageTs: row.messageTs },
            identities: local,
            temperatureF: candidate.weather.temperatureF,
            weatherSource: candidate.weather.source,
            ...(candidate.weather.observedAt ? { observedAt: candidate.weather.observedAt } : {}),
            ...(candidate.weather.manualWeather
              ? { manualWeather: candidate.weather.manualWeather }
              : {}),
            fetchedAt: candidate.fetchedAt,
          },
          read,
          config.revision,
          (session) => options.inbox.fence(context, row, session),
        );
        await options.result?.(context, routedSource, result.status, result.entryId);
        await options.inbox.finish(
          context,
          row,
          result.status === 'archived'
            ? 'ignored'
            : ['saved', 'unchanged'].includes(result.status)
              ? 'synced'
              : 'review',
          result.status,
          300000,
          candidate.eventInstanceId,
          result.entryId,
        );
      } catch (error) {
        const code =
          error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
            ? error.message
            : 'SOURCE_RETRY_REQUIRED';
        if (code === 'SOURCE_CONFIGURATION_CHANGED') {
          await options.inbox.finish(context, row, 'ignored', code, 0);
          return;
        }
        if (code === 'AUTOMATIC_CAPTURE_DISABLED') {
          await options.inbox.finish(
            context,
            row,
            row.entryId ? 'review' : 'ignored',
            code,
            900000,
          );
          return;
        }
        if (
          sourceVerified &&
          [
            'OFFICIAL_EVENT_REVIEW',
            'OFFICIAL_EVENT_AMBIGUOUS',
            'EVENT_TIMEZONE_AMBIGUOUS',
            'EVENT_TIMEZONE_UNAVAILABLE',
            'ACTUAL_ATTENDANCE_INCOMPLETE',
            'AMBIGUOUS_LOCAL_IDENTITIES',
          ].includes(code)
        )
          await options.result?.(context, row, 'SOURCE_REVIEW');
        await options.inbox.finish(
          context,
          row,
          'review',
          code,
          Math.min(900000, 15000 * 2 ** Math.min(6, row.attempts)),
        );
      } finally {
        clearInterval(heartbeat);
      }
    },
  };
}
