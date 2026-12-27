import { z } from 'zod';
import { manualNationWeatherSchema } from '../../shared/nation-weather.ts';
import {
  roundingRule,
  scoringTemperature,
  temperatureSnapshotSchema,
} from '../../shared/temperature-snapshot.ts';
import type { Entry } from './entry-repository.ts';
import { type NationReference, nationReferenceSchema } from './nation-reference.ts';
import { validateWorkoutReference } from './workout-reference.ts';
export const nationInputSchema = nationReferenceSchema
  .omit({ identities: true })
  .extend({
    identities: nationReferenceSchema.shape.identities,
    temperatureF: z.number(),
    weatherSource: z.enum(['nws', 'open-meteo', 'manual']),
    manualWeather: manualNationWeatherSchema.optional(),
    observedAt: z.iso.datetime().optional(),
    fetchedAt: z.date(),
  })
  .refine(
    (input) =>
      input.weatherSource === 'manual'
        ? !!input.manualWeather &&
          input.manualWeather.temperature_f === input.temperatureF &&
          !input.observedAt
        : !!input.observedAt && !input.manualWeather,
    { message: 'F3 Nation App weather provenance must match its source.' },
  );
export type NationInput = z.infer<typeof nationInputSchema>;
/** Source aliases retain the accepted provenance while weather and attendance may advance. */
export function canonicalNationInput(
  input: NationInput,
  prior: NationReference | undefined,
  manual: boolean,
): NationInput {
  if (!prior) return input;
  const next = { ...input, source: prior.source };
  if (prior.linkOrigin === 'manual') {
    next.linkOrigin = 'manual';
    delete next.trustedBotUserId;
    if (prior.trustedBotUserId) next.trustedBotUserId = prior.trustedBotUserId;
  }
  if (!manual && prior.destinationChannelId) next.destinationChannelId = prior.destinationChannelId;
  delete next.backblastRoute;
  if (prior.backblastRoute) next.backblastRoute = prior.backblastRoute;
  return next;
}

export function nationFacts(
  raw: unknown,
  localAoId: string,
  competitionTimezone: string,
  now: Date,
) {
  const input = nationInputSchema.parse(raw);
  const marker = 'USYSTEM';
  const original = validateWorkoutReference(
    {
      aoId: localAoId,
      paxUserIds: [marker],
      localDate: input.localDate,
      localStartTime: input.localStartTime,
      timezone: input.timezone,
    },
    new Set([localAoId]),
    new Set([marker]),
    now,
  ).workoutReference;
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: competitionTimezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(original.startAtUtc)
      .map((p) => [p.type, p.value]),
  );
  const date = `${parts.year}-${parts.month}-${parts.day}`,
    time = `${parts.hour}:${parts.minute}`;
  const minutes = (Date.parse(`${date}T${time}:00Z`) - original.startAtUtc.getTime()) / 60000;
  const offset = `${minutes < 0 ? '-' : '+'}${String(Math.floor(Math.abs(minutes) / 60)).padStart(2, '0')}:${String(Math.abs(minutes) % 60).padStart(2, '0')}`;
  const reference = validateWorkoutReference(
    {
      aoId: localAoId,
      paxUserIds: [marker],
      localDate: date,
      localStartTime: time,
      timezone: competitionTimezone,
      offset,
    },
    new Set([localAoId]),
    new Set([marker]),
    now,
  ).workoutReference;
  const identities = [...input.identities].sort((a, b) => a.userId.localeCompare(b.userId));
  if (
    new Set(identities.map((i) => i.userId)).size !== identities.length ||
    new Set(identities.map((i) => i.f3UserId)).size !== identities.length
  )
    throw new Error('AMBIGUOUS_LOCAL_IDENTITIES');
  return {
    workoutReference: reference,
    paxUserIds: identities.map((i) => i.userId),
    sourceQUserIds: identities.filter((i) => i.isQ).map((i) => i.userId),
    temperatureF: scoringTemperature(input.temperatureF),
    temperatureSnapshot: temperatureSnapshotSchema.parse({
      origin: 'f3-nation',
      eventInstanceId: input.eventInstanceId,
      regionId: input.regionId,
      aoId: input.aoId,
      temperatureF: input.temperatureF,
      scoringTemperatureF: scoringTemperature(input.temperatureF),
      roundingRule,
      weatherSource: input.weatherSource,
      ...(input.observedAt ? { observedAt: input.observedAt } : {}),
      ...(input.manualWeather ? { manualWeather: input.manualWeather } : {}),
      fetchedAt: input.fetchedAt,
    }),
    nationReference: nationReferenceSchema.parse({ ...input, identities }),
  };
}
/** Operational fetch time is not a competition fact; replay creates no revision. */
type ComparableFacts = Pick<
  Entry,
  | 'workoutReference'
  | 'temperatureF'
  | 'temperatureSnapshot'
  | 'paxUserIds'
  | 'sourceQUserIds'
  | 'nationReference'
>;
export function sameNationFacts(a: ComparableFacts, b: ComparableFacts): boolean {
  const stable = (v: ComparableFacts) => ({
    workoutReference: v.workoutReference,
    temperatureF: v.temperatureF,
    temperatureSnapshot: { ...v.temperatureSnapshot, fetchedAt: undefined },
    paxUserIds: v.paxUserIds,
    sourceQUserIds: v.sourceQUserIds,
    nationReference: v.nationReference,
  });
  return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}
