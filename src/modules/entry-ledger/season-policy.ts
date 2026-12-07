import { z } from 'zod';
import { scoringBandSchema } from '../../shared/scoring-bands.ts';
export const seasonPolicySnapshotSchema = z.object({
  scoringPolicyId: z.uuid(),
  scoringPolicyRevision: z.number().int().positive(),
  bands: z.array(scoringBandSchema).min(1),
});
export const seasonScoringSchema = z.object({
  schemaVersion: z.literal(1),
  applied: seasonPolicySnapshotSchema,
  desired: seasonPolicySnapshotSchema,
});
export type SeasonScoring = z.infer<typeof seasonScoringSchema>;
type Reference = { scoringPolicyId: string; scoringPolicyRevision: number };
/** Never infer historic bands from the current regional template. Ambiguity fails closed. */
export function legacySeasonPolicy(
  season: { publishedScoring?: Reference },
  entries: readonly Reference[],
  template: Reference,
): Reference {
  const reference = season.publishedScoring ?? entries[0] ?? template;
  if (
    !season.publishedScoring &&
    entries.some(
      (e) =>
        e.scoringPolicyId !== reference.scoringPolicyId ||
        e.scoringPolicyRevision !== reference.scoringPolicyRevision,
    )
  )
    throw new Error('SEASON_POLICY_MIGRATION_AMBIGUOUS');
  return {
    scoringPolicyId: reference.scoringPolicyId,
    scoringPolicyRevision: reference.scoringPolicyRevision,
  };
}
export function seasonPolicyConfiguration<
  T extends Reference & { scoringBands: z.infer<typeof scoringBandSchema>[] },
>(configuration: T, scoring: SeasonScoring): T {
  return {
    ...configuration,
    scoringPolicyId: scoring.applied.scoringPolicyId,
    scoringPolicyRevision: scoring.applied.scoringPolicyRevision,
    scoringBands: scoring.applied.bands,
  };
}
