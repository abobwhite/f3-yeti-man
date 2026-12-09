import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { jsonFingerprint } from '../../../shared/json-fingerprint.ts';
import { manualNationWeatherSchema } from '../../../shared/nation-weather.ts';
import { scoringTemperature } from '../../../shared/temperature-snapshot.ts';
import { f3Id } from './directory.ts';

export { manualNationWeatherSchema } from '../../../shared/nation-weather.ts';

const inputSchema = z.object({
  eventInstanceId: f3Id,
  regionId: f3Id,
  aoId: f3Id,
  localDate: z.iso.date(),
  temperatureF: z.number().min(-40).max(120),
  operationId: z.uuid(),
  replace: z.boolean().default(false),
  expectedWeatherFingerprint: z.string().length(64).optional(),
  actor: manualNationWeatherSchema.shape.entered_by,
});
export type WeatherAddition = z.infer<typeof inputSchema>;
const eventSchema = z.object({
  id: f3Id,
  orgId: f3Id,
  startDate: z.iso.date(),
  org: z.object({ id: f3Id, parentId: f3Id }),
  isActive: z.literal(true),
  isPrivate: z.literal(false),
  meta: z.record(z.string(), z.unknown()).nullish(),
});
export type WeatherWriteEvent = z.infer<typeof eventSchema>;
export type WeatherWriteBody = {
  id: number;
  orgId: number;
  startDate: string;
  meta: Record<string, unknown>;
};

/** A positive no-POST outcome, scoped to this add attempt (never to recovery of an older write). */
export class NationWeatherWriteNotAttempted extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : 'NATION_EDIT_REVIEW_REQUIRED', { cause });
  }
}

/** User-approved read/merge/write: preserve fresh metadata; replace weather only for an explicit reviewed correction. */
export function createNationWeatherWriter(options: {
  api: {
    get(path: string, query?: Record<string, string>, authenticated?: boolean): Promise<unknown>;
    updateEventInstance(body: WeatherWriteBody): Promise<unknown>;
  };
  authorize(input: WeatherAddition, event: WeatherWriteEvent): Promise<void>;
  now?: () => Date;
}) {
  async function read(input: WeatherAddition) {
    const event = eventSchema.parse(
      await options.api.get(`/v1/event-instance/id/${input.eventInstanceId}`, {}, true),
    );
    if (
      event.id !== input.eventInstanceId ||
      event.orgId !== input.aoId ||
      event.org.id !== input.aoId ||
      event.org.parentId !== input.regionId ||
      event.startDate !== input.localDate
    )
      throw new Error('NATION_EVENT_CHANGED');
    return event;
  }
  return {
    async recover(raw: WeatherAddition) {
      const input = inputSchema.parse(raw),
        event = await read(input);
      await options.authorize(input, event);
      const weather = manualNationWeatherSchema.safeParse(event.meta?.weather);
      if (
        !weather.success ||
        weather.data.operation_id !== input.operationId ||
        weather.data.temperature_f !== input.temperatureF ||
        weather.data.entered_by.nationUserId !== input.actor.nationUserId ||
        weather.data.entered_by.teamId !== input.actor.teamId ||
        weather.data.entered_by.userId !== input.actor.userId
      )
        throw new Error('NATION_WRITE_UNCERTAIN');
      return { status: 'confirmed' as const, weather: weather.data };
    },
    async add(raw: WeatherAddition) {
      let attempted = false;
      try {
        const input = inputSchema.parse(raw);
        scoringTemperature(input.temperatureF);
        const before = await read(input);
        await options.authorize(input, before);
        const prior = before.meta?.weather;
        if (prior != null) {
          const ours = manualNationWeatherSchema.safeParse(prior);
          if (
            ours.success &&
            ours.data.operation_id === input.operationId &&
            ours.data.temperature_f === input.temperatureF &&
            ours.data.entered_by.nationUserId === input.actor.nationUserId &&
            ours.data.entered_by.teamId === input.actor.teamId &&
            ours.data.entered_by.userId === input.actor.userId
          )
            return { status: 'confirmed' as const, weather: ours.data };
          if (!input.replace) return { status: 'existing' as const, weather: prior };
        }
        if (
          input.replace &&
          (!input.expectedWeatherFingerprint ||
            input.expectedWeatherFingerprint !== jsonFingerprint(prior ?? null))
        )
          throw new Error('NATION_WEATHER_CHANGED');
        const entered = manualNationWeatherSchema.parse({
          status: 'captured',
          source: 'manual',
          temperature_f: input.temperatureF,
          operation_id: input.operationId,
          entered_at: (options.now?.() ?? new Date()).toISOString(),
          entered_by: input.actor,
        });
        const previous =
          prior && typeof prior === 'object' && !Array.isArray(prior)
            ? (prior as Record<string, unknown>)
            : {};
        const weather = {
          ...previous,
          ...(previous.status === 'captured' &&
          (previous.source === 'nws' || previous.source === 'open-meteo') &&
          !Object.hasOwn(previous, 'original_capture')
            ? { original_capture: structuredClone(previous) }
            : {}),
          ...entered,
        };
        attempted = true;
        try {
          await options.api.updateEventInstance({
            id: before.id,
            orgId: before.orgId,
            startDate: before.startDate,
            meta: { ...before.meta, weather },
          });
        } catch (error) {
          if (error instanceof Error && error.message === 'F3_API_WRITE_UNAUTHORIZED') throw error;
          if (
            error instanceof Error &&
            'status' in error &&
            (error.status === 401 || error.status === 403)
          )
            throw new Error('NATION_WRITE_AUTHORIZATION_DENIED');
          if (
            error instanceof Error &&
            'status' in error &&
            typeof error.status === 'number' &&
            error.status >= 400 &&
            error.status < 500 &&
            error.status !== 408 &&
            error.status !== 429
          )
            throw new Error('NATION_WRITE_REJECTED');
          // A timeout may follow a committed write. Read its identity before declaring success.
        }
        let after: WeatherWriteEvent;
        try {
          after = await read(input);
        } catch {
          throw new Error('NATION_WRITE_UNCERTAIN');
        }
        const confirmed = manualNationWeatherSchema.safeParse(after.meta?.weather);
        if (!confirmed.success || !isDeepStrictEqual(after.meta?.weather, weather))
          throw new Error('NATION_WRITE_UNCERTAIN');
        return { status: 'confirmed' as const, weather: confirmed.data };
      } catch (error) {
        if (!attempted) throw new NationWeatherWriteNotAttempted(error);
        throw error;
      }
    },
  };
}
