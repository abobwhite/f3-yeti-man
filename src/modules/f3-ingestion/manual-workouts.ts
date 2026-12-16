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
import { type F3Directory, f3Id, f3Pages } from '../workspace-foundation/f3-nation/directory.ts';
import type { IngestionSlack } from './automatic-capture.ts';
import { createF3BackblastReader, type F3BackblastRead } from './f3-backblast.ts';
import { createNationIdentities } from './identities.ts';
import type { createSourceInbox } from './inbox.ts';
import { createOfficialSource, sourceTimezone } from './official-source.ts';
import { parseBackblast, trustedBotSchema } from './source.ts';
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
    async events(regionId: number, aoId: number, date: string, context?: WorkspaceContext) {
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
        z.object({
          id: f3Id,
          orgId: f3Id,
          startDate: z.iso.date(),
          startTime: z.string(),
          name: z.string().nullish(),
          backblastTs: z.number().nullish(),
          isPrivate: z.boolean().optional(),
          isActive: z.boolean().optional(),
        }),
        'eventInstances',
        'totalCount',
      );
      if (
        rows.some((r) => r.orgId !== aoId || r.startDate !== date) ||
        rows.length > 100 ||
        new Set(rows.map((r) => r.id)).size !== rows.length
      )
        throw new Error('OFFICIAL_EVENT_AMBIGUOUS');
      return rows.filter((r) => r.backblastTs && r.isPrivate !== true && r.isActive !== false);
    },
    async load(context: WorkspaceContext, raw: NationTarget, resume = false) {
      const target = nationTargetSchema.parse(raw),
        config = await options.configuration.assertConfigured(context),
        slack = await options.slack(context);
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
        const catalog = await options.directory.region(target.regionId, context),
          ao = catalog.aos.find((a) => a.id === target.aoId);
        if (!ao) throw new Error('NATION_EVENT_CHANGED');
        const event = z
          .object({
            id: f3Id,
            orgId: f3Id,
            startDate: z.iso.date(),
            backblastTs: z.number().nullish(),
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
          event.startDate !== target.localDate ||
          !event.slackChannels?.backblast?.channelId
        )
          throw new Error('NATION_EVENT_CHANGED');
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
          channelId: event.slackChannels.backblast.channelId,
        });
        if (result.status !== 'candidate') throw new Error('OFFICIAL_EVENT_REVIEW');
        candidate = result;
        if (target.kind === 'direct')
          officialSource = {
            channelId: event.slackChannels.backblast.channelId,
            messageTs: candidate.backblastMessageTs,
          };
        regionId = target.regionId;
        aoId = target.aoId;
        aoName = ao.name;
        timezone = sourceTimezone(candidate, regionId === config.f3NationRegionId, config.timezone);
        fence =
          target.kind === 'attachment' && entry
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
      let destination = target.kind === 'direct' ? target.channelId : undefined;
      if (
        target.kind === 'attachment' &&
        regionId !== config.f3NationRegionId &&
        config.downrangeChannelId
      )
        destination = config.downrangeChannelId;
      if (destination && (target.kind === 'direct' || destination !== target.channelId))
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
