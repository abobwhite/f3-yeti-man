import { z } from 'zod';
import { jsonFingerprint } from '../../shared/json-fingerprint.ts';
import { manualNationWeatherSchema } from '../../shared/nation-weather.ts';
import { roundingRule, scoringTemperature } from '../../shared/temperature-snapshot.ts';
import type { F3NationClient } from '../workspace-foundation/f3-nation/client.ts';
import { f3Id, f3Pages, f3Time, parseF3 } from '../workspace-foundation/f3-nation/directory.ts';

const instanceRow = z.object({
  id: f3Id,
  orgId: f3Id,
  startDate: z.iso.date(),
  startTime: z.string().nullish(),
});
const instanceDetail = instanceRow.extend({
  isActive: z.boolean(),
  isPrivate: z.boolean(),
  backblastTs: z.number().nonnegative().nullish(),
  org: z.object({ id: f3Id, parentId: f3Id, name: z.string().min(1).max(300).optional() }),
  location: z
    .object({
      latitude: z.number().min(-90).max(90).nullable(),
      longitude: z.number().min(-180).max(180).nullable(),
    })
    .nullish(),
  paxCount: z.number().int().nonnegative(),
  fngCount: z.number().int().nonnegative(),
  meta: z.unknown().optional(),
  slackChannels: z.object({ backblast: z.object({ channelId: z.string() }).nullish() }).optional(),
});
const attendanceSchema = z.object({
  attendance: z
    .array(
      z.object({
        userId: f3Id,
        eventInstanceId: f3Id,
        isPlanned: z.boolean(),
        user: z.object({ id: f3Id, f3Name: z.string().max(300).nullable() }),
        attendanceType: z.string().max(80),
      }),
    )
    .max(1000),
});
export type BackblastLookup = {
  regionId: number;
  aoId: number;
  localDate: string;
  channelId: string;
  eventInstanceId?: number;
  localStartTime?: string;
  manualStartTime?: string;
  source?: { teamId: string; channelId: string; messageTs: string; downrange: boolean };
};
export type ExternalAttendee = { f3UserId: number; label: string | null; isQ: boolean };
export type BackblastWeather = import('../../shared/nation-weather.ts').NationWeatherRead;

const weatherEnvelope = z.object({ weather: z.unknown().optional() });
const weatherStatus = z.object({ status: z.enum(['captured', 'unavailable']) });
const capturedWeather = z.object({
  status: z.literal('captured'),
  source: z.enum(['nws', 'open-meteo']),
  observed_at: z.iso.datetime(),
  temperature_f: z.number(),
});

/** Weather failure is field-level review, never a substitute for actual air temperature. */
function readWeather(meta: unknown): BackblastWeather {
  if (meta == null) return { status: 'review', reason: 'MISSING' };
  const envelope = weatherEnvelope.safeParse(meta);
  if (!envelope.success) return { status: 'review', reason: 'INVALID' };
  if (envelope.data.weather == null) return { status: 'review', reason: 'MISSING' };
  const manual = manualNationWeatherSchema.safeParse(envelope.data.weather);
  if (manual.success)
    return {
      status: 'available',
      temperatureF: manual.data.temperature_f,
      scoringTemperatureF: scoringTemperature(manual.data.temperature_f),
      roundingRule,
      source: 'manual',
      manualWeather: manual.data,
    };
  const status = weatherStatus.safeParse(envelope.data.weather);
  if (!status.success) return { status: 'review', reason: 'INVALID' };
  if (status.data.status === 'unavailable') return { status: 'review', reason: 'UNAVAILABLE' };
  const captured = capturedWeather.safeParse(envelope.data.weather);
  if (!captured.success) return { status: 'review', reason: 'INVALID' };
  const { temperature_f: temperatureF, source, observed_at: observedAt } = captured.data;
  if (temperatureF < -40 || temperatureF > 120) return { status: 'review', reason: 'OUT_OF_RANGE' };
  return {
    status: 'available',
    temperatureF,
    scoringTemperatureF: scoringTemperature(temperatureF),
    roundingRule,
    source,
    observedAt,
  };
}

export type F3BackblastRead =
  | {
      status: 'candidate';
      backblastMessageTs: string;
      aoName?: string;
      backblastChannelId?: string;
      coordinates?: { latitude: number; longitude: number };
      eventInstanceId: number;
      localDate: string;
      localStartTime: string;
      manualStartTime?: true;
      attendees: ExternalAttendee[];
      reportedPaxCount: number;
      fngCount: number;
      fetchedAt: Date;
      weather: BackblastWeather;
      weatherFingerprint: string;
      warnings: string[];
    }
  | {
      status: 'review';
      reason: 'NOT_FOUND' | 'AMBIGUOUS' | 'NOT_BACKBLAST' | 'SOURCE_MISMATCH' | 'API_UNAVAILABLE';
    };

/** Read candidates only. Callers must supply foundation-authorized region/AO/channel scope. */
export function createF3BackblastReader(api: F3NationClient, now = () => new Date()) {
  return {
    async read(input: BackblastLookup): Promise<F3BackblastRead> {
      f3Id.parse(input.regionId);
      f3Id.parse(input.aoId);
      z.iso.date().parse(input.localDate);
      if (input.eventInstanceId !== undefined) f3Id.parse(input.eventInstanceId);
      try {
        let id = input.eventInstanceId;
        if (!id) {
          const rows = await f3Pages(
            (p) =>
              api.get(
                '/v1/event-instance',
                {
                  regionOrgId: String(input.regionId),
                  aoOrgId: String(input.aoId),
                  startDate: input.localDate,
                  startDateTo: input.localDate,
                  pageIndex: String(p),
                  pageSize: '100',
                },
                true,
              ),
            instanceRow,
            'eventInstances',
            'totalCount',
          );
          if (
            rows.some((r) => r.orgId !== input.aoId || r.startDate !== input.localDate) ||
            new Set(rows.map((r) => r.id)).size !== rows.length
          )
            return { status: 'review', reason: 'SOURCE_MISMATCH' };
          const candidates = rows.filter(
            (r) =>
              !input.localStartTime ||
              (!!r.startTime && f3Time(r.startTime) === input.localStartTime),
          );
          if (candidates.length !== 1)
            return { status: 'review', reason: candidates.length ? 'AMBIGUOUS' : 'NOT_FOUND' };
          id = candidates[0].id;
        }
        const event = parseF3(
          instanceDetail,
          await api.get(`/v1/event-instance/id/${id}`, { includeSlackChannelId: 'true' }, true),
        );
        const usedManualTime = !event.startTime && !!input.manualStartTime;
        if (
          event.id !== id ||
          event.orgId !== input.aoId ||
          event.org.id !== input.aoId ||
          event.org.parentId !== input.regionId ||
          event.startDate !== input.localDate ||
          (input.localStartTime &&
            (!event.startTime || f3Time(event.startTime) !== input.localStartTime)) ||
          (!input.source?.downrange &&
            event.slackChannels?.backblast?.channelId !== input.channelId)
        )
          return { status: 'review', reason: 'SOURCE_MISMATCH' };
        if (input.source) {
          const source = input.source;
          if (source.channelId !== input.channelId)
            return { status: 'review', reason: 'SOURCE_MISMATCH' };
          if (source.downrange) {
            const proof = z
              .object({
                downrange_posts: z
                  .array(z.object({ team_id: z.string(), channel: z.string(), ts: z.string() }))
                  .max(100),
              })
              .safeParse(event.meta);
            if (
              !proof.success ||
              !proof.data.downrange_posts.some(
                (p) =>
                  p.team_id === source.teamId &&
                  p.channel === source.channelId &&
                  p.ts === source.messageTs,
              )
            )
              return { status: 'review', reason: 'SOURCE_MISMATCH' };
          } else if (Number(source.messageTs) !== event.backblastTs)
            return { status: 'review', reason: 'SOURCE_MISMATCH' };
        }
        if (!event.isActive || event.isPrivate || !event.backblastTs)
          return { status: 'review', reason: 'NOT_BACKBLAST' };
        const rawTime = event.startTime || input.manualStartTime;
        if (!rawTime) return { status: 'review', reason: 'NOT_BACKBLAST' };
        const time = f3Time(rawTime);
        const { attendance } = parseF3(
          attendanceSchema,
          await api.get(`/v1/attendance/event-instance/${id}`, { isPlanned: 'false' }, true),
        );
        if (
          attendance.some((a) => a.eventInstanceId !== id || a.user.id !== a.userId || a.isPlanned)
        )
          return { status: 'review', reason: 'SOURCE_MISMATCH' };
        const attendees = new Map<number, ExternalAttendee>();
        for (const a of attendance) {
          // Unknown roles do not establish actual attendance.
          const isQ = a.attendanceType === 'q' || a.attendanceType === 'co_q';
          if (!isQ && a.attendanceType !== 'pax') continue;
          const prior = attendees.get(a.userId);
          attendees.set(a.userId, {
            f3UserId: a.userId,
            label: a.user.f3Name,
            isQ: isQ || !!prior?.isQ,
          });
        }
        return {
          status: 'candidate',
          backblastMessageTs: event.backblastTs.toFixed(6),
          eventInstanceId: id,
          ...(event.slackChannels?.backblast?.channelId
            ? { backblastChannelId: event.slackChannels.backblast.channelId }
            : {}),
          ...(event.org.name ? { aoName: event.org.name } : {}),
          ...(typeof event.location?.latitude === 'number' &&
          typeof event.location.longitude === 'number'
            ? {
                coordinates: {
                  latitude: event.location.latitude,
                  longitude: event.location.longitude,
                },
              }
            : {}),
          localDate: event.startDate,
          localStartTime: time,
          ...(usedManualTime ? { manualStartTime: true as const } : {}),
          attendees: [...attendees.values()],
          reportedPaxCount: event.paxCount,
          fngCount: event.fngCount,
          fetchedAt: now(),
          weather: readWeather(event.meta),
          weatherFingerprint: jsonFingerprint(
            weatherEnvelope.safeParse(event.meta).data?.weather ?? null,
          ),
          warnings: [
            'F3 identities require confirmed local Slack attendance; identity linking is deferred.',
            ...(attendees.size !== event.paxCount
              ? ['Official attendance count differs from resolved actual-attendance records.']
              : []),
            ...(event.fngCount ? ['FNGs may not have local Slack identities.'] : []),
          ],
        };
      } catch {
        return { status: 'review', reason: 'API_UNAVAILABLE' };
      }
    },
  };
}
