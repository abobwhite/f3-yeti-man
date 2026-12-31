import { z } from 'zod';
import type { createEntryProvider } from '../entry-ledger/entries.ts';
import type { createNationEntryProvider } from '../entry-ledger/nation-entries.ts';
import { requirePublicLocalChannel } from '../workspace-foundation/channels.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { workspaceNationClient } from '../workspace-foundation/f3-nation/client.ts';
import type { F3Directory } from '../workspace-foundation/f3-nation/directory.ts';
import type { IngestionSlack } from './automatic-capture.ts';
import { createF3BackblastReader } from './f3-backblast.ts';
import { createNationIdentities } from './identities.ts';
import { sourceTimezone } from './official-source.ts';

/** Refresh accepted manual and imported bindings; no national catalog or Slack-history harvest. */
export function createManualLinkRefresh(options: {
  ledger: Pick<
    ReturnType<typeof createNationEntryProvider>,
    'nextManualRefresh' | 'finishManualRefresh' | 'fenceManualRefresh' | 'begin' | 'accept'
  >;
  entries: Pick<ReturnType<typeof createEntryProvider>, 'getSummaryState'>;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'resolveAutomationContext' | 'assertActive'
  >;
  configuration: Pick<
    ReturnType<typeof createConfigurationProvider>,
    'readIngestionConfiguration' | 'assertConfigured'
  >;
  api: F3NationClient;
  directory: F3Directory;
  slack(context: WorkspaceContext): Promise<IngestionSlack>;
  now?: () => Date;
}) {
  const identities = createNationIdentities(options.api);
  return {
    async runOnce() {
      const lease = await options.ledger.nextManualRefresh();
      if (!lease) return;
      let context: WorkspaceContext | undefined;
      try {
        context = await options.contexts.resolveAutomationContext(lease.teamId);
        if (context.regionId !== lease.regionId) throw new Error('SOURCE_TENANT_MAPPING_CHANGED');
        const stored = await options.configuration.readIngestionConfiguration(context),
          config = await options.configuration.assertConfigured(context, stored.revision),
          state = await options.entries.getSummaryState(context, lease.entryId),
          ref = state.entry.nationReference;
        if (state.entry.status !== 'active' || state.locked || !ref || ref.linkOrigin !== 'manual')
          return;
        const slack = await options.slack(context);
        await requirePublicLocalChannel(
          context,
          state.channelId,
          slack,
          options.contexts.assertActive,
        );
        const api = await workspaceNationClient(options.api, context),
          reader = createF3BackblastReader(api, options.now);
        const catalog = await options.directory.region(ref.regionId, context),
          ao = catalog.aos.find((a) => a.id === ref.aoId);
        if (!ao) throw new Error('NATION_EVENT_CHANGED');
        const event = z
          .object({
            slackChannels: z
              .object({ backblast: z.object({ channelId: z.string() }).nullish() })
              .optional(),
          })
          .parse(
            await api.get(
              `/v1/event-instance/id/${ref.eventInstanceId}`,
              { includeSlackChannelId: 'true' },
              true,
            ),
          );
        if (!event.slackChannels?.backblast?.channelId) throw new Error('OFFICIAL_EVENT_REVIEW');
        const read = await options.ledger.begin(context, ref.eventInstanceId);
        const candidate = await reader.read({
          regionId: ref.regionId,
          aoId: ref.aoId,
          eventInstanceId: ref.eventInstanceId,
          localDate: ref.localDate,
          channelId: event.slackChannels.backblast.channelId,
          manualStartTime: ref.manualStartTime ? ref.localStartTime : undefined,
        });
        if (
          candidate.status !== 'candidate' ||
          candidate.weather.status !== 'available' ||
          candidate.attendees.length < Math.max(0, candidate.reportedPaxCount - candidate.fngCount)
        )
          return;
        const weather = candidate.weather,
          local = await identities.resolve(
            context.teamId,
            candidate.attendees,
            read.identities,
            slack,
            context,
          );
        if (lease.quiet && local.length < candidate.attendees.length) return;
        const active = context;
        const { manualStartTime: _priorManualTime, ...reference } = ref;
        await options.ledger.accept(
          context,
          {
            ...reference,
            aoName: ao.name,
            localDate: candidate.localDate,
            localStartTime: candidate.localStartTime,
            ...(candidate.manualStartTime ? { manualStartTime: true as const } : {}),
            timezone: sourceTimezone(
              candidate,
              ref.regionId === config.f3NationRegionId,
              config.timezone,
            ),
            identities: local,
            temperatureF: weather.temperatureF,
            weatherSource: weather.source,
            ...(weather.observedAt ? { observedAt: weather.observedAt } : {}),
            ...(weather.manualWeather ? { manualWeather: weather.manualWeather } : {}),
            fetchedAt: candidate.fetchedAt,
          },
          read,
          config.revision,
          (session) => options.ledger.fenceManualRefresh(active, lease, session),
        );
      } finally {
        if (context && context.regionId === lease.regionId)
          await options.ledger.finishManualRefresh(context, lease, 300000);
      }
    },
  };
}
