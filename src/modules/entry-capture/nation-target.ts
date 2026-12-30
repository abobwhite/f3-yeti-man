import { z } from 'zod';

const f3Id = z.number().int().positive().safe();
const manualStartTime = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
  .optional();
const ref = {
  channelId: z.string().regex(/^C[A-Z0-9]+$/),
  messageTs: z.string().regex(/^\d+\.\d+$/),
};
export const nationTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('source'), ...ref, version: z.number().int().positive() }),
  z.object({
    kind: z.literal('direct'),
    backfill: z
      .object({ runId: z.uuid(), seasonId: z.uuid(), cutoff: z.iso.datetime() })
      .optional(),
    channelId: z.string().regex(/^C[A-Z0-9]+$/),
    eventInstanceId: f3Id,
    regionId: f3Id,
    aoId: f3Id,
    localDate: z.iso.date(),
    manualStartTime,
  }),
  z.object({
    kind: z.literal('attachment'),
    ...ref,
    entryId: z.uuid(),
    entryVersion: z.number().int().positive(),
    eventInstanceId: f3Id,
    regionId: f3Id,
    aoId: f3Id,
    localDate: z.iso.date(),
    manualStartTime,
  }),
]);
export type NationTarget = z.infer<typeof nationTargetSchema>;

import type { ClientSession } from 'mongodb';
import type { NationWeatherRead } from '../../shared/nation-weather.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { NationInput, NationReadToken } from './nation-capture.ts';

export type NationWorkout = {
  config: ReadyConfiguration;
  base: Omit<NationInput, 'temperatureF' | 'weatherSource' | 'manualWeather' | 'observedAt'>;
  weather: NationWeatherRead;
  weatherFingerprint: string;
  read: NationReadToken;
  fence(session: ClientSession): Promise<void>;
  accepted?(entryId: string, session: ClientSession): Promise<void>;
};
export interface NationWorkouts {
  refreshTarget(context: WorkspaceContext, target: NationTarget): Promise<NationTarget>;
  entryTarget(context: WorkspaceContext, entryId: string): Promise<NationTarget | undefined>;
  load(context: WorkspaceContext, target: NationTarget, resume?: boolean): Promise<NationWorkout>;
  events(
    regionId: number,
    aoId: number,
    date: string,
    context?: WorkspaceContext,
    includeUnscheduled?: boolean,
  ): Promise<{ id: number; startTime: string | null; name?: string | null }[]>;
}
