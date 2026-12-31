import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import type { createMessageViews } from '../entry-capture/message-views.ts';
import type { NationInput, NationReadToken } from '../entry-capture/nation-capture.ts';
import { type NationTarget, nationTargetSchema } from '../entry-capture/nation-target.ts';
import type { createEntryProvider } from '../entry-ledger/entries.ts';
import { requirePublicLocalDestination } from '../workspace-foundation/channels.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { workspaceNationClient } from '../workspace-foundation/f3-nation/client.ts';
import {
  type F3Directory,
  f3Id,
  f3Pages,
  f3Time,
} from '../workspace-foundation/f3-nation/directory.ts';
import type { IngestionSlack } from './automatic-capture.ts';
import { createF3BackblastReader, type F3BackblastRead } from './f3-backblast.ts';
import { createNationIdentities } from './identities.ts';
import type { createSourceInbox } from './inbox.ts';
import { createOfficialSource, sourceTimezone } from './official-source.ts';
import { parseBackblast, trustedBotSchema } from './source.ts';

const pickerInstanceSchema = z.object({
  id: f3Id,
  orgId: f3Id,
  startDate: z.iso.date(),
  startTime: z.string().nullish(),
  name: z.string().nullish(),
  isPrivate: z.boolean().optional(),
  isActive: z.boolean().optional(),
});
const pickerDetailSchema = pickerInstanceSchema.extend({
  org: z.object({ id: f3Id, parentId: f3Id }),
  isPrivate: z.boolean(),
  isActive: z.boolean(),
  backblastTs: z.number().nonnegative().nullish(),
});

export function createManualNationWorkouts(options: {
  api: F3NationClient;
  directory: F3Directory;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'assertConfigured'>;
  entries: Pick<ReturnType<typeof createEntryProvider>, 'getEntry'>;
  views: ReturnType<typeof createMessageViews>;
  inbox: ReturnType<typeof createSourceInbox>;
  assertActive(context: WorkspaceContext): Promise<unknown>;
  slack(context: WorkspaceContext): Promise<IngestionSlack>;
  begin(
    context: WorkspaceContext,
    id: number,
    adoption?: { entryId: string; version: number },
  ): Promise<NationReadToken>;
  authorizeBackfill?(
    context: WorkspaceContext,
    target: Extract<NationTarget, { kind: 'direct' }>,
    session?: ClientSession,
  ): Promise<void>;
  now?: () => Date;
}) {
  const identities = createNationIdentities(options.api);
  return {
    async entryTarget(
      context: WorkspaceContext,
      entryId: string,
    ): Promise<NationTarget | undefined> {
      const api = await workspaceNationClient(options.api, context);
      const entry = await options.entries.getEntry(context, entryId);
      if (!entry.nationReference) return;
      const ref = entry.nationReference;
      if (ref.linkOrigin !== 'manual') {
        const source = await options.inbox.get(context, ref.source);
        return {
          kind: 'source',
          channelId: source.channelId,
          messageTs: source.messageTs,
          version: source.version,
        };
      }
      const view = await options.views.get(context, entryId);
      if (!view?.canonical || view.status === 'uncertain') throw new Error('SOURCE_CHANGED');
      const current = z
        .object({
          id: f3Id,
          orgId: f3Id,
          startDate: z.iso.date(),
          org: z.object({ id: f3Id, parentId: f3Id }),
        })
        .parse(
          await api.get(
            `/v1/event-instance/id/${ref.eventInstanceId}`,
            { includeSlackChannelId: 'true' },
            true,
          ),
        );
      if (current.id !== ref.eventInstanceId || current.orgId !== current.org.id)
        throw new Error('NATION_EVENT_CHANGED');
      return {
        kind: 'attachment',
        ...view.canonical,
        entryId,
        entryVersion: entry.version,
        eventInstanceId: ref.eventInstanceId,
        regionId: current.org.parentId,
        aoId: current.orgId,
        localDate: current.startDate,
        ...(ref.manualStartTime ? { manualStartTime: ref.localStartTime } : {}),
      };
    },
    async refreshTarget(context: WorkspaceContext, target: NationTarget): Promise<NationTarget> {
      if (target.kind === 'direct') return target;
      if (target.kind === 'attachment')
        return (await this.entryTarget(context, target.entryId)) ?? target;
      const source = await options.inbox.get(context, {
        channelId: target.channelId,
        messageTs: target.messageTs,
      });
      return {
        kind: 'source',
        channelId: source.channelId,
        messageTs: source.messageTs,
        version: source.version,
      };
    },
    async events(
      regionId: number,
      aoId: number,
      date: string,
      context?: WorkspaceContext,
      includeUnscheduled = false,
    ) {
      const api = context ? await workspaceNationClient(options.api, context) : options.api;
      f3Id.parse(regionId);
      f3Id.parse(aoId);
      z.iso.date().parse(date);
      const catalog = await options.directory.region(regionId, context);
      if (!catalog.aos.some((a) => a.id === aoId)) throw new Error('NATION_EVENT_CHANGED');
      const rows = await f3Pages(
        (page) =>
          api.get(
            '/v1/event-instance',
            {
              regionOrgId: String(regionId),
              aoOrgId: String(aoId),
              startDate: date,
              startDateTo: date,
              pageIndex: String(page),
              pageSize: '100',
            },
            true,
          ),
        pickerInstanceSchema,
        'eventInstances',
        'totalCount',
      );
      if (
        rows.some((r) => r.orgId !== aoId || r.startDate !== date) ||
        rows.length > 100 ||
        new Set(rows.map((r) => r.id)).size !== rows.length
      )
        throw new Error('OFFICIAL_EVENT_AMBIGUOUS');
      // Posting evidence is available on the detail, including for Backblast-created workouts.
      const visible = rows.filter(
        (r) => (r.startTime || includeUnscheduled) && r.isPrivate !== true && r.isActive !== false,
      );
      const posted: { id: number; startTime: string | null; name: string | null | undefined }[] =
        [];
      const detailConcurrency = 8;
      for (let i = 0; i < visible.length; i += detailConcurrency) {
        const results = await Promise.allSettled(
          visible.slice(i, i + detailConcurrency).map(async (row) => {
            const detail = pickerDetailSchema.parse(
              await api.get(`/v1/event-instance/id/${row.id}`, {}, true),
            );
            if (
              detail.id !== row.id ||
              detail.orgId !== aoId ||
              detail.org.id !== aoId ||
              detail.org.parentId !== regionId ||
              detail.startDate !== date ||
              (!detail.startTime && !includeUnscheduled) ||
              !detail.backblastTs ||
              !detail.isActive ||
              detail.isPrivate
            )
              return undefined;
            if (detail.startTime) f3Time(detail.startTime);
            return {
              id: detail.id,
              startTime: detail.startTime || null,
              name: detail.name ?? row.name,
            };
          }),
        );
        for (const result of results)
          if (result.status === 'fulfilled' && result.value) posted.push(result.value);
      }
      return posted;
    },
    async load(context: WorkspaceContext, raw: NationTarget, resume = false) {
      const target = nationTargetSchema.parse(raw);
      const backfill = target.kind === 'direct' ? target.backfill : undefined;
      const verifyBackfill = async (session?: ClientSession) => {
        if (!backfill || target.kind !== 'direct' || !options.authorizeBackfill)
          throw Error('BACKFILL_NOT_AUTHORIZED');
        await options.authorizeBackfill(context, target, session);
      };
      if (backfill) await verifyBackfill();
      const config = await options.configuration.assertConfigured(context),
        slack = await options.slack(context);
      if (!backfill)
        await requirePublicLocalDestination(
          context,
          target.channelId,
          context.actorUserId,
          slack,
          options.assertActive,
        );
      let candidate: Extract<F3BackblastRead, { status: 'candidate' }>,
        read: NationReadToken,
        regionId: number,
        aoId: number,
        aoName: string,
        timezone: string;
      const api = await workspaceNationClient(options.api, context),
        official = createOfficialSource(api, options.directory, options.now),
        reader = createF3BackblastReader(api, options.now);
      let officialSource: { channelId: string; messageTs: string } | undefined;
      let route: NationInput['backblastRoute'];
      let fence: (session: ClientSession) => Promise<void>;
      let accepted: ((entryId: string, session: ClientSession) => Promise<void>) | undefined;
      if (target.kind === 'source') {
        const source = await options.inbox.get(context, target);
        if (!config.trustedF3BotUserId) throw new Error('SOURCE_CONFIGURATION_CHANGED');
        const identity = trustedBotSchema.parse(
          await slack.users.info({ user: config.trustedF3BotUserId }),
        );
        const rawMessage = await slack.message(source.channelId, source.messageTs);
        const message = z
          .object({
            ts: z.literal(source.messageTs),
            bot_id: z.literal(identity.user.profile.bot_id),
            user: z.string().optional(),
            thread_ts: z.string().optional(),
          })
          .parse(rawMessage);
        if (
          identity.user.id !== config.trustedF3BotUserId ||
          identity.user.team_id !== context.teamId ||
          (message.user && message.user !== identity.user.id) ||
          (message.thread_ts && message.thread_ts !== source.messageTs)
        )
          throw new Error('UNTRUSTED_SOURCE');
        const parsed = parseBackblast(rawMessage);
        if (!parsed) throw new Error('UNSUPPORTED_MESSAGE');
        const match = await official.resolve(
          config,
          source,
          parsed,
          (id) => options.begin(context, id),
          context,
        );
        ({ candidate, read, regionId, aoId, aoName, timezone } = match);
        route = match.backblastRoute;
        fence = (session) => options.inbox.fenceManual(context, source, session);
        accepted = (entryId, session) =>
          options.inbox.confirmManual(context, source, entryId, session);
      } else {
        if (
          target.kind === 'direct' &&
          !(
            target.channelId === config.downrangeChannelId ||
            config.aos.some((a) => a.active && a.channelId === target.channelId)
          )
        )
          throw Error('SOURCE_CONFIGURATION_CHANGED');
        const entry =
          target.kind === 'attachment'
            ? await options.entries.getEntry(context, target.entryId)
            : undefined;
        const view =
          target.kind === 'attachment'
            ? await options.views.get(context, target.entryId)
            : undefined;
        if (target.kind === 'attachment') {
          if (
            !entry ||
            (!resume && entry.version !== target.entryVersion) ||
            (resume &&
              entry.version !== target.entryVersion &&
              entry.nationReference?.eventInstanceId !== target.eventInstanceId) ||
            entry.status !== 'active' ||
            (entry.nationReference &&
              entry.nationReference.eventInstanceId !== target.eventInstanceId)
          )
            throw Error('VERSION_CONFLICT');
          if (
            view?.canonical?.channelId !== target.channelId ||
            view.canonical.messageTs !== target.messageTs ||
            view.status === 'uncertain'
          )
            throw Error('SOURCE_CHANGED');
        }
        if (
          backfill &&
          (target.regionId !== config.f3NationRegionId ||
            !config.aos.some(
              (ao) =>
                ao.active && ao.f3NationAoId === target.aoId && ao.channelId === target.channelId,
            ))
        )
          throw Error('BACKFILL_OUTSIDE_WINDOW');
        const catalog = await options.directory.region(target.regionId, context),
          ao = catalog.aos.find((a) => a.id === target.aoId);
        if (!ao) throw new Error('NATION_EVENT_CHANGED');
        const event = z
          .object({
            id: f3Id,
            orgId: f3Id,
            startDate: z.iso.date(),
            startTime: z.string().nullish(),
            backblastTs: z.number().nonnegative().nullish(),
            isPrivate: z.boolean().optional(),
            isActive: z.boolean().optional(),
            slackChannels: z
              .object({ backblast: z.object({ channelId: z.string() }).nullish() })
              .optional(),
          })
          .parse(
            await api.get(
              `/v1/event-instance/id/${target.eventInstanceId}`,
              { includeSlackChannelId: 'true' },
              true,
            ),
          );
        if (
          event.id !== target.eventInstanceId ||
          event.orgId !== target.aoId ||
          event.startDate !== target.localDate
        )
          throw new Error('NATION_EVENT_CHANGED');
        if (backfill && (!event.backblastTs || event.isPrivate || event.isActive === false))
          throw Error('NATION_BACKBLAST_NOT_POSTED');
        const manualStartTime = backfill ? undefined : target.manualStartTime;
        if (!event.startTime && !manualStartTime) throw Error('NATION_WORKOUT_TIME_REQUIRED');
        const sourceChannel = event.slackChannels?.backblast?.channelId;
        if (!sourceChannel) throw new Error('NATION_BACKBLAST_CHANNEL_UNAVAILABLE');
        read = await options.begin(
          context,
          target.eventInstanceId,
          entry ? { entryId: entry.entryId, version: entry.version } : undefined,
        );
        if (target.kind === 'direct') {
          if (read.version > 0 && !resume) throw Error('NATION_ENTRY_ALREADY_EXISTS');
        }
        const result = await reader.read({
          regionId: target.regionId,
          aoId: target.aoId,
          localDate: target.localDate,
          eventInstanceId: target.eventInstanceId,
          channelId: sourceChannel,
          manualStartTime,
        });
        if (result.status === 'review') {
          if (result.reason === 'API_UNAVAILABLE') throw new Error('F3_API_UNAVAILABLE');
          if (result.reason === 'NOT_BACKBLAST') throw new Error('NATION_BACKBLAST_NOT_POSTED');
          throw new Error('NATION_EVENT_CHANGED');
        }
        candidate = result;
        if (backfill && Number(candidate.backblastMessageTs) * 1000 > Date.parse(backfill.cutoff))
          throw Error('BACKFILL_OUTSIDE_WINDOW');
        if (target.kind === 'direct')
          officialSource = {
            channelId: sourceChannel,
            messageTs: candidate.backblastMessageTs,
          };
        regionId = target.regionId;
        aoId = target.aoId;
        aoName = ao.name;
        timezone = sourceTimezone(candidate, regionId === config.f3NationRegionId, config.timezone);
        fence = backfill
          ? verifyBackfill
          : target.kind === 'attachment' && entry
            ? (session) => options.views.fenceReference(context, entry.entryId, target, session)
            : async () => {
                await options.assertActive(context);
              };
      }
      if (candidate.attendees.length < Math.max(0, candidate.reportedPaxCount - candidate.fngCount))
        throw new Error('ACTUAL_ATTENDANCE_INCOMPLETE');
      const local = await identities.resolve(
        context.teamId,
        candidate.attendees,
        read.identities,
        slack,
        context,
      );
      if (backfill && (!local.length || local.length < candidate.attendees.length))
        throw Error('BACKFILL_ATTENDANCE_UNRESOLVED');
      let destination = target.kind === 'direct' ? target.channelId : undefined;
      if (
        target.kind === 'attachment' &&
        regionId !== config.f3NationRegionId &&
        config.downrangeChannelId
      )
        destination = config.downrangeChannelId;
      if (
        !backfill &&
        destination &&
        (target.kind === 'direct' || destination !== target.channelId)
      )
        await requirePublicLocalDestination(
          context,
          destination,
          context.actorUserId,
          slack,
          options.assertActive,
        );
      if (target.kind !== 'direct')
        officialSource = { channelId: target.channelId, messageTs: target.messageTs };
      if (!officialSource) throw Error('OFFICIAL_EVENT_REVIEW');
      const base = {
        ...(target.kind !== 'source'
          ? {
              linkOrigin: 'manual' as const,
              ...(destination ? { destinationChannelId: destination } : {}),
            }
          : { trustedBotUserId: config.trustedF3BotUserId }),
        ...(route ? { backblastRoute: route } : {}),
        eventInstanceId: candidate.eventInstanceId,
        regionId,
        aoId,
        aoName,
        localDate: candidate.localDate,
        localStartTime: candidate.localStartTime,
        ...(candidate.manualStartTime ? { manualStartTime: true as const } : {}),
        timezone,
        source: officialSource,
        identities: local,
        fetchedAt: candidate.fetchedAt,
      };
      return {
        config,
        base,
        weather: candidate.weather,
        weatherFingerprint: candidate.weatherFingerprint,
        read,
        fence,
        ...(accepted ? { accepted } : {}),
      };
    },
  };
}
