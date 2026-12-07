import type { ClientSession, Db } from 'mongodb';
import type { ScoringBand } from '../../shared/scoring-bands.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import { entrySchema } from './entry-repository.ts';
import { legacySeasonPolicy, seasonScoringSchema } from './season-policy.ts';
import { createSeasonRepository, type Season } from './season-repository.ts';
export type PolicyReader = (
  context: WorkspaceContext,
  reference: { scoringPolicyId: string; scoringPolicyRevision: number },
  session?: ClientSession,
) => Promise<readonly ScoringBand[]>;
/** Versioned, transactional compatibility step. No entry fact, score, audit or lock is rewritten.
 * Legacy regional operations finish through their original coordinator before ownership is copied.
 */
export async function migrateSeasonPolicy(
  db: Db,
  c: WorkspaceContext,
  season: Season,
  config: ReadyConfiguration,
  session: ClientSession,
  readPolicy?: PolicyReader,
  readOnly = false,
): Promise<Season & { scoring: NonNullable<Season['scoring']> }> {
  if (season.scoring) return { ...season, scoring: season.scoring };
  if (!readOnly && (config.scoringUpdate || season.pendingScoringOperationId))
    throw new Error('SCORING_UPDATE_IN_PROGRESS');
  const raw = await db
    .collection('entries')
    .find({ teamId: c.teamId, regionId: c.regionId, seasonId: season.seasonId }, { session })
    .limit(10001)
    .toArray();
  if (raw.length > 10000) throw new Error('SEASON_POLICY_MIGRATION_CAPACITY_EXCEEDED');
  const reference = legacySeasonPolicy(
    season,
    raw.map((e) => entrySchema.parse(e)),
    config,
  );
  const bands =
    reference.scoringPolicyId === config.scoringPolicyId &&
    reference.scoringPolicyRevision === config.scoringPolicyRevision
      ? config.scoringBands
      : await readPolicy?.(c, reference, session);
  if (!bands) throw new Error('SCORING_POLICY_HISTORY_UNAVAILABLE');
  const snapshot = { ...reference, bands };
  const scoring = seasonScoringSchema.parse({
    schemaVersion: 1,
    applied: snapshot,
    desired: snapshot,
  });
  if (readOnly) return { ...season, scoring };
  const next = { ...season, scoring, mutationFence: season.mutationFence + 1 };
  await createSeasonRepository(db).update(season, next, session);
  return next;
}
