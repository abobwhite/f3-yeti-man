type SeasonOption = {
  seasonId: string;
  startDate: string;
  endDate: string;
  selector: string;
  label: string;
};

export class SeasonSelectionRequired extends Error {
  readonly upcoming: readonly { selector: string; label: string }[];
  constructor(upcoming: readonly { selector: string; label: string }[]) {
    super('REPORT_SEASON_SELECTION_REQUIRED');
    this.upcoming = upcoming;
  }
}

export function regionLocalDate(now: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (name: string) => parts.find((p) => p.type === name)?.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** Pure shared selection: consumers never invent or create a season. */
export function selectReportSeason<T extends SeasonOption>(
  seasons: readonly T[],
  localDate: string,
  selector?: string,
): T {
  if (selector !== undefined) {
    const selected = seasons.find((season) => season.selector === selector);
    if (!selected) throw new Error('REPORT_SEASON_UNKNOWN');
    return selected;
  }
  const current = seasons.find((s) => s.startDate <= localDate && s.endDate >= localDate);
  if (current) return current;
  const started = seasons
    .filter((s) => s.startDate <= localDate)
    .sort((a, b) => b.startDate.localeCompare(a.startDate) || a.seasonId.localeCompare(b.seasonId));
  if (started[0]) return started[0];
  throw new SeasonSelectionRequired(seasons.map(({ selector, label }) => ({ selector, label })));
}
