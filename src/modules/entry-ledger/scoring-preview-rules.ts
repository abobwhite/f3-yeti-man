import { type ScoringBand, validateScoringBands } from '../../shared/scoring-bands.ts';
import { hasEarnedPatch, pointsForTemperature, sumPoints } from './scoring.ts';

type Fact = {
  entryId: string;
  temperatureF: number;
  pointsPerPax: number;
  paxUserIds: string[];
  status: 'active' | 'archived';
  workoutReference: { localDate: string; aoId: string };
};
function standings(entries: readonly Fact[], points: (entry: Fact) => number, threshold?: number) {
  const users = new Map<string, { points: number[]; dates: Set<string> }>();
  for (const entry of entries) {
    if (entry.status !== 'active') continue;
    const value = points(entry);
    for (const user of new Set(entry.paxUserIds)) {
      const row = users.get(user) ?? { points: [], dates: new Set<string>() };
      row.points.push(value);
      if (value > 0) row.dates.add(entry.workoutReference.localDate);
      users.set(user, row);
    }
  }
  const rows = [...users]
    .map(([userId, row]) => ({ userId, points: sumPoints(row.points), days: row.dates.size }))
    .sort((a, b) => b.points - a.points || b.days - a.days || a.userId.localeCompare(b.userId));
  let rank = 0;
  return rows.map((row, index) => {
    const prior = rows[index - 1];
    if (!prior || prior.points !== row.points || prior.days !== row.days) rank = index + 1;
    return { ...row, rank, patch: hasEarnedPatch(row.points, threshold) };
  });
}
/** One season's impact; archived facts are recalculated but never contribute to competition metrics. */
export function scoringImpact(
  facts: readonly Fact[],
  input: readonly ScoringBand[],
  beforeThreshold?: number,
  afterThreshold = beforeThreshold,
) {
  const bands = validateScoringBands(input);
  const projected = (entry: Fact) => pointsForTemperature(entry.temperatureF, bands);
  const before = standings(facts, (entry) => entry.pointsPerPax, beforeThreshold),
    after = standings(facts, projected, afterThreshold);
  const afterByUser = new Map(after.map((row) => [row.userId, row]));
  const aos = new Map<string, { old: number[]; next: number[] }>();
  for (const entry of facts) {
    if (entry.status !== 'active') continue;
    const row = aos.get(entry.workoutReference.aoId) ?? { old: [], next: [] };
    for (const _user of new Set(entry.paxUserIds)) {
      row.old.push(entry.pointsPerPax);
      row.next.push(projected(entry));
    }
    aos.set(entry.workoutReference.aoId, row);
  }
  const aoRows = [...aos]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([aoId, row]) => ({
      aoId,
      oldPoints: sumPoints(row.old),
      newPoints: sumPoints(row.next),
    }));
  const ranked = (field: 'oldPoints' | 'newPoints') => {
    const ordered = [...aoRows].sort((a, b) => b[field] - a[field] || a.aoId.localeCompare(b.aoId));
    let rank = 0;
    return new Map(
      ordered.map((row, index) => {
        if (index === 0 || ordered[index - 1]?.[field] !== row[field]) rank = index + 1;
        return [row.aoId, rank];
      }),
    );
  };
  const oldRanks = ranked('oldPoints'),
    newRanks = ranked('newPoints');
  function required<T>(value: T | undefined): T {
    if (value === undefined) throw new Error('SCORING_IMPACT_INVARIANT');
    return value;
  }
  return {
    retainedEntries: facts.length,
    activeEntries: facts.filter((x) => x.status === 'active').length,
    oldTotal: sumPoints(aoRows.map((x) => x.oldPoints)),
    newTotal: sumPoints(aoRows.map((x) => x.newPoints)),
    entries: facts.map((entry) => ({
      entryId: entry.entryId,
      status: entry.status,
      oldPoints: entry.pointsPerPax,
      newPoints: projected(entry),
    })),
    pax: before
      .sort((a, b) => a.userId.localeCompare(b.userId))
      .map((row) => ({
        userId: row.userId,
        before: row,
        after: required(afterByUser.get(row.userId)),
      })),
    aos: aoRows.map((row) => ({
      ...row,
      oldRank: required(oldRanks.get(row.aoId)),
      newRank: required(newRanks.get(row.aoId)),
    })),
  };
}
