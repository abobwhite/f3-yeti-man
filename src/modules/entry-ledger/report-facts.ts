import { z } from 'zod';
import type { Entry } from './entry-repository.ts';
export const reportFactSchema = z.object({
  entryId: z.uuid(),
  aoId: z.string().min(1),
  localDate: z.iso.date(),
  localStartTime: z.string(),
  timezone: z.string(),
  startAtUtc: z.date(),
  temperatureF: z.number().min(-40).max(120),
  points: z.number().int().nonnegative().safe(),
  userIds: z.array(z.string()),
});
export type ReportFact = z.infer<typeof reportFactSchema>;
export function reportFact(entry: Entry): ReportFact {
  return reportFactSchema.parse({
    entryId: entry.entryId,
    ...entry.workoutReference,
    temperatureF: entry.temperatureSnapshot?.temperatureF ?? entry.temperatureF,
    points: entry.pointsPerPax,
    userIds: [...new Set(entry.paxUserIds)],
  });
}
