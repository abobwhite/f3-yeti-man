import { z } from 'zod';
import { manualNationWeatherSchema } from './nation-weather.ts';
import { temperatureSchema } from './scoring-bands.ts';

export const roundingRule = 'nearest-integer-half-away-from-zero-v1' as const;
const actualTemperature = z.number().min(-40).max(120);

/** Preserve the source reading; this integer alone is used with inclusive scoring bands. */
export function scoringTemperature(input: unknown): number {
  const value = actualTemperature.parse(input);
  const rounded = Math.sign(value) * Math.round(Math.abs(value));
  return rounded === 0 ? 0 : rounded;
}

const fields = {
  temperatureF: actualTemperature,
  scoringTemperatureF: temperatureSchema,
  roundingRule: z.literal(roundingRule),
};
const officialId = z.number().int().positive().safe();
export const temperatureSnapshotSchema = z
  .discriminatedUnion('origin', [
    z.strictObject({ origin: z.literal('manual'), ...fields }),
    z.strictObject({
      origin: z.literal('f3-nation'),
      ...fields,
      eventInstanceId: officialId,
      regionId: officialId,
      aoId: officialId,
      weatherSource: z.enum(['nws', 'open-meteo', 'manual']).optional(),
      manualWeather: manualNationWeatherSchema.optional(),
      observedAt: z.iso.datetime().optional(),
      fetchedAt: z.date(),
    }),
  ])
  .refine(
    (snapshot) =>
      snapshot.origin !== 'f3-nation' ||
      (snapshot.weatherSource === 'manual'
        ? !!snapshot.manualWeather &&
          snapshot.manualWeather.temperature_f === snapshot.temperatureF &&
          !snapshot.observedAt
        : !snapshot.manualWeather),
    {
      message:
        'Manual F3 Nation App weather requires matching entry provenance, not provider observations.',
    },
  )
  .refine(
    (snapshot) => scoringTemperature(snapshot.temperatureF) === snapshot.scoringTemperatureF,
    {
      message: 'Snapshot scoring temperature does not match its recorded normalization rule.',
    },
  );
export type TemperatureSnapshot = z.infer<typeof temperatureSnapshotSchema>;

export function manualTemperatureSnapshot(input: unknown): TemperatureSnapshot {
  const temperatureF = temperatureSchema.parse(input);
  return temperatureSnapshotSchema.parse({
    origin: 'manual',
    temperatureF,
    scoringTemperatureF: temperatureF,
    roundingRule,
  });
}
