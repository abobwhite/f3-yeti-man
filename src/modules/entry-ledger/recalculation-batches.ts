import { z } from 'zod';
import type { ScoringBand } from '../../shared/scoring-bands.ts';
import { type Entry, entrySchema, scoreSchema } from './entry-repository.ts';
import { pointsForTemperature } from './scoring.ts';
export const stagedScoreSchema = scoreSchema.extend({
  operationId: z.uuid(),
  state: z.literal('staged'),
});
export const stagedRevisionSchema = z.object({
  teamId: z.string(),
  regionId: z.uuid(),
  operationId: z.uuid(),
  generationId: z.uuid(),
  entryId: z.uuid(),
  factVersion: z.number().int().positive(),
  actorUserId: z.string().min(1),
  reason: z.string().trim().min(1).max(500),
  stagedAt: z.date(),
  before: entrySchema,
  after: entrySchema,
});
export function stageEntryScore(
  entry: Entry,
  policy: { _id: string; revision: number; bands: readonly ScoringBand[] },
  intent: { operationId: string; generationId: string; actorUserId: string; reason: string },
  now: Date,
) {
  const points = pointsForTemperature(entry.temperatureF, policy.bands);
  const after = entrySchema.parse({
    ...entry,
    pointsPerPax: points,
    scoringPolicyId: policy._id,
    scoringPolicyRevision: policy.revision,
    generationId: intent.generationId,
    // A scoring generation changes derived values, not the source fact version.
    version: entry.version,
    updatedBy: intent.actorUserId,
    updatedAt: now,
  });
  return {
    score: stagedScoreSchema.parse({
      teamId: entry.teamId,
      regionId: entry.regionId,
      entryId: entry.entryId,
      seasonId: entry.seasonId,
      factVersion: entry.version,
      generationId: intent.generationId,
      scoringPolicyId: policy._id,
      scoringPolicyRevision: policy.revision,
      pointsPerPax: points,
      operationId: intent.operationId,
      state: 'staged',
    }),
    revision: stagedRevisionSchema.parse({
      ...intent,
      teamId: entry.teamId,
      regionId: entry.regionId,
      entryId: entry.entryId,
      factVersion: entry.version,
      stagedAt: now,
      before: entry,
      after,
    }),
  };
}
export function nextCheckpoint(
  before: { expectedCount: number; stagedCount: number; cursor?: string },
  ids: readonly string[],
  last: boolean,
) {
  let cursor = before.cursor;
  for (const id of ids) {
    if (cursor !== undefined && id <= cursor) throw new Error('RECALCULATION_CURSOR_CONFLICT');
    cursor = id;
  }
  const stagedCount = before.stagedCount + ids.length;
  if (stagedCount > before.expectedCount || (last && stagedCount !== before.expectedCount))
    throw new Error('RECALCULATION_FACTS_CHANGED');
  return {
    ...before,
    stagedCount,
    ...(cursor ? { cursor } : {}),
    status: last ? ('staged' as const) : ('pending' as const),
  };
}
export function retryRecalculation(status: string, retries: number) {
  if (status !== 'error') throw new Error('RECALCULATION_NOT_FAILED');
  if (retries >= 5) throw new Error('RECALCULATION_RETRY_EXHAUSTED');
  return retries + 1;
}
