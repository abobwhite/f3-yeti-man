import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { Entry } from './entry-repository.ts';

export type PublishedScoring = {
  generationId: string;
  scoringPolicyId: string;
  scoringPolicyRevision: number;
};
type Projection = PublishedScoring & {
  teamId: string;
  regionId: string;
  seasonId: string;
  entryId: string;
  factVersion: number;
  pointsPerPax: number;
};
export function resolvePublishedScore(
  entry: Entry,
  pointer: PublishedScoring | undefined,
  projection: Projection | undefined,
): Entry {
  if (!pointer) return entry;
  if (
    !projection ||
    projection.teamId !== entry.teamId ||
    projection.regionId !== entry.regionId ||
    projection.entryId !== entry.entryId ||
    projection.seasonId !== entry.seasonId ||
    projection.factVersion !== entry.version ||
    projection.generationId !== pointer.generationId ||
    projection.scoringPolicyId !== pointer.scoringPolicyId ||
    projection.scoringPolicyRevision !== pointer.scoringPolicyRevision ||
    !Number.isSafeInteger(projection.pointsPerPax) ||
    projection.pointsPerPax < 0
  )
    throw new Error('PUBLISHED_SCORE_UNAVAILABLE');
  return { ...entry, ...pointer, pointsPerPax: projection.pointsPerPax };
}
export function assertPublicationReady(
  progress: { status: string; expectedCount: number; stagedCount: number },
  facts: number,
  scores: number,
  revisions: number,
) {
  if (
    progress.status !== 'staged' ||
    progress.stagedCount !== progress.expectedCount ||
    facts !== progress.expectedCount ||
    scores !== facts ||
    revisions !== facts
  )
    throw new Error('INCOMPLETE_GENERATION');
}
export const publishedScoringSchema = z.object({
  generationId: z.string().min(1),
  scoringPolicyId: z.uuid(),
  scoringPolicyRevision: z.number().int().positive(),
});
const projectionSchema = publishedScoringSchema.extend({
  teamId: z.string(),
  regionId: z.uuid(),
  seasonId: z.uuid(),
  entryId: z.uuid(),
  factVersion: z.number().int().positive(),
  pointsPerPax: z.number().int().nonnegative().safe(),
});
/** Call within a snapshot transaction so facts and pointers share a read timestamp. */
export async function publishedEntries(
  db: Db,
  entries: Entry[],
  session?: ClientSession,
): Promise<Entry[]> {
  const key = (entry: Entry) => `${entry.teamId}:${entry.regionId}:${entry.entryId}`;
  const result = new Map<string, Entry>();
  for (const entry of entries) result.set(key(entry), entry);
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const key = `${entry.teamId}:${entry.regionId}:${entry.seasonId}`;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    const first = group[0];
    const tenant = { teamId: first.teamId, regionId: first.regionId };
    const season = await db
      .collection('seasons')
      .findOne({ ...tenant, seasonId: first.seasonId }, { session });
    if (!season) throw new Error('SEASON_NOT_FOUND');
    if (!season.publishedScoring) continue;
    const pointer = publishedScoringSchema.parse(season.publishedScoring);
    const raw = await db
      .collection('entryScoreGenerations')
      .find(
        {
          ...tenant,
          seasonId: first.seasonId,
          generationId: pointer.generationId,
          $or: group.map((e) => ({ entryId: e.entryId, factVersion: e.version })),
        },
        { session },
      )
      .toArray();
    const scores = new Map(
      raw.map((x) => {
        const p = projectionSchema.parse(x);
        return [p.entryId, p];
      }),
    );
    for (const entry of group)
      result.set(key(entry), resolvePublishedScore(entry, pointer, scores.get(entry.entryId)));
  }
  return entries.map((entry) => result.get(key(entry)) ?? entry);
}
export async function publishedEntry(
  db: Db,
  entry: Entry,
  session?: ClientSession,
): Promise<Entry> {
  return (await publishedEntries(db, [entry], session))[0];
}
