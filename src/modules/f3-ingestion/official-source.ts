import { find } from 'geo-tz';
import { z } from 'zod';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { type F3Directory, f3Id, f3Pages } from '../workspace-foundation/f3-nation/directory.ts';
import { createF3BackblastReader, type F3BackblastRead } from './f3-backblast.ts';
import type { SourceRow } from './inbox.ts';
import type { ParsedBackblast } from './source.ts';
export function sourceTimezone(
  candidate: { coordinates?: { latitude: number; longitude: number } },
  local: boolean,
  timezone: string,
  lookup = find,
) {
  if (candidate.coordinates) {
    const zones = lookup(candidate.coordinates.latitude, candidate.coordinates.longitude);
    if (zones.length === 1) return zones[0];
    throw new Error('EVENT_TIMEZONE_AMBIGUOUS');
  }
  if (local) return timezone;
  throw new Error('EVENT_TIMEZONE_UNAVAILABLE');
}
export function createOfficialSource(
  api: F3NationClient,
  directory: F3Directory,
  now = () => new Date(),
) {
  const reader = createF3BackblastReader(api, now);
  return {
    async resolve<T>(
      config: ReadyConfiguration,
      row: SourceRow,
      parsed: ParsedBackblast,
      beforeRead: (eventInstanceId: number) => Promise<T>,
    ) {
      const mapped = config.aos.find((a) => a.active && a.channelId === row.channelId);
      const downrange = !!config.downrangeChannelId && row.channelId === config.downrangeChannelId;
      if (!mapped && !downrange) throw new Error('SOURCE_CONFIGURATION_CHANGED');
      let regionId = config.f3NationRegionId,
        aoId = mapped?.f3NationAoId;
      if (downrange) {
        const { regionLabel, aoLabel } = parsed;
        if (!regionLabel || !aoLabel) throw new Error('OFFICIAL_EVENT_REVIEW');
        const matches = await directory.searchRegions(regionLabel);
        const regions = matches.filter(
          (r) => r.name.toLocaleLowerCase() === regionLabel.toLocaleLowerCase(),
        );
        if (matches.length >= 100 || regions.length !== 1)
          throw new Error('OFFICIAL_EVENT_AMBIGUOUS');
        const catalog = await directory.region(regions[0].id),
          aos = catalog.aos.filter(
            (a) => a.name.toLocaleLowerCase() === aoLabel.toLocaleLowerCase(),
          );
        if (aos.length !== 1) throw new Error('OFFICIAL_EVENT_AMBIGUOUS');
        regionId = catalog.id;
        aoId = aos[0].id;
      }
      if (!aoId) throw new Error('OFFICIAL_EVENT_REVIEW');
      let ids = parsed.eventInstanceId ? [parsed.eventInstanceId] : undefined;
      if (downrange && !ids) {
        const rows = await f3Pages(
          (p) =>
            api.get(
              '/v1/event-instance',
              {
                regionOrgId: String(regionId),
                aoOrgId: String(aoId),
                startDate: parsed.localDate,
                startDateTo: parsed.localDate,
                pageIndex: String(p),
                pageSize: '100',
              },
              true,
            ),
          z.object({ id: f3Id, orgId: f3Id, startDate: z.iso.date() }),
          'eventInstances',
          'totalCount',
        );
        if (
          rows.length > 20 ||
          rows.some((r) => r.orgId !== aoId || r.startDate !== parsed.localDate) ||
          new Set(rows.map((r) => r.id)).size !== rows.length
        )
          throw new Error('OFFICIAL_EVENT_AMBIGUOUS');
        ids = rows.map((r) => r.id);
      }
      const candidates: Extract<F3BackblastRead, { status: 'candidate' }>[] = [];
      for (const id of ids ?? [undefined]) {
        const result = await reader.read({
          regionId,
          aoId,
          localDate: parsed.localDate,
          channelId: row.channelId,
          eventInstanceId: id,
          source: {
            teamId: row.teamId,
            channelId: row.channelId,
            messageTs: row.messageTs,
            downrange,
          },
        });
        if (result.status === 'candidate') candidates.push(result);
        else if (result.reason === 'API_UNAVAILABLE') throw new Error('F3_API_UNAVAILABLE');
      }
      if (candidates.length !== 1) throw new Error('OFFICIAL_EVENT_REVIEW');
      // Candidate discovery is not a scoring read. Fence the event before a fresh read.
      const read = await beforeRead(candidates[0].eventInstanceId);
      const latest = await reader.read({
        regionId,
        aoId,
        localDate: parsed.localDate,
        channelId: row.channelId,
        eventInstanceId: candidates[0].eventInstanceId,
        source: {
          teamId: row.teamId,
          channelId: row.channelId,
          messageTs: row.messageTs,
          downrange,
        },
      });
      if (latest.status !== 'candidate') throw new Error('OFFICIAL_EVENT_REVIEW');
      const candidate = latest;
      if (candidate.attendees.length < Math.max(0, candidate.reportedPaxCount - candidate.fngCount))
        throw new Error('ACTUAL_ATTENDANCE_INCOMPLETE');
      return {
        read,
        candidate,
        regionId,
        aoId,
        timezone: sourceTimezone(candidate, regionId === config.f3NationRegionId, config.timezone),
        aoName: candidate.aoName ?? mapped?.name ?? parsed.aoLabel ?? `F3 AO #${aoId}`,
      };
    },
  };
}
