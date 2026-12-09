import { z } from 'zod';

const f3Id = z.number().int().positive().safe();
const slackId = z.string().regex(/^[A-Z][A-Z0-9]+$/);
export const manualNationWeatherSchema = z.object({
  status: z.literal('captured'),
  source: z.literal('manual'),
  temperature_f: z.number().min(-40).max(120),
  entered_at: z.iso.datetime(),
  entered_by: z.object({ nationUserId: f3Id, teamId: slackId, userId: slackId }),
  operation_id: z.uuid(),
});

export type NationWeatherRead =
  | {
      status: 'available';
      temperatureF: number;
      scoringTemperatureF: number;
      roundingRule: typeof import('./temperature-snapshot.ts').roundingRule;
      source: 'nws' | 'open-meteo' | 'manual';
      observedAt?: string;
      manualWeather?: z.infer<typeof manualNationWeatherSchema>;
    }
  | {
      status: 'review';
      reason: 'MISSING' | 'UNAVAILABLE' | 'INVALID' | 'OUT_OF_RANGE';
    };
