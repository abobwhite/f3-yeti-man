import { defaultChallengeThreshold } from '../../shared/challenge-threshold.ts';
import { displayWorkoutDate } from '../../shared/date-format.ts';
import type { ReportFact } from '../entry-ledger/report-facts.ts';
export const reportTypes = ['leaderboard', 'cold', 'aos', 'ao', 'me'] as const;
export type ReportType = (typeof reportTypes)[number];
export const reportDefinitions = {
  leaderboard: {
    id: 'pax-leaderboard',
    title: 'Yeti Man Leaderboard',
    schedulable: true,
    details: ['days', 'attendanceCount'],
  },
  cold: {
    id: 'cold-entry-leaderboard',
    title: 'Yeti Man Cold Leaderboard',
    schedulable: true,
    details: ['points', 'days'],
  },
  aos: {
    id: 'ao-leaderboard',
    title: 'Yeti Man AO Leaderboard',
    schedulable: true,
    details: ['entries', 'attendanceCount'],
  },
  ao: {
    id: 'ao-results',
    title: 'Yeti Man AO Leaders',
    schedulable: true,
    details: ['days', 'attendanceCount'],
  },
  me: { id: 'personal-results', title: 'My Yeti Man Score', schedulable: false, details: [] },
} as const;

export type ReportQuery = { type: ReportType; selector?: string; aoSelector?: string };
export type ReportRow = {
  id: string;
  label: string;
  points: number;
  days: number;
  attendanceCount: number;
  cold: number;
  rank: number;
  regionalPoints: number;
  detail?: string;
};
export function parseReportCommand(text: string): ReportQuery | undefined {
  const parts = text.trim().split(/\s+/);
  const type = parts.shift()?.toLowerCase() as ReportType;
  if (!reportTypes.includes(type)) return undefined;
  const seasons = parts.filter((p) => p.startsWith('season:'));
  const aos = parts.filter((p) => p.startsWith('ao:'));
  if (seasons.length > 1 || aos.length > 1) throw new Error('REPORT_COMMAND_INVALID');
  const selector = seasons[0]?.slice(7);
  if (selector !== undefined && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(selector))
    throw new Error('REPORT_COMMAND_INVALID');
  const rest = parts.filter((p) => !p.startsWith('season:') && !p.startsWith('ao:'));
  const aoSelector = aos[0]?.slice(3) ?? (type === 'ao' ? rest.join(' ') : undefined);
  if (
    (type !== 'ao' && rest.length) ||
    (type === 'ao' && aos.length && rest.length) ||
    (type === 'ao' && !aoSelector) ||
    (aos.length && type !== 'ao' && type !== 'cold') ||
    aos[0] === 'ao:'
  )
    throw new Error('REPORT_COMMAND_INVALID');
  return { type, ...(selector ? { selector } : {}), ...(aoSelector ? { aoSelector } : {}) };
}
function ranked(rows: ReportRow[], type: ReportType): ReportRow[] {
  const value = (r: ReportRow) => (type === 'cold' ? r.cold : r.points);
  const days = (r: ReportRow) => (type === 'leaderboard' || type === 'ao' ? r.days : 0);
  const sorted = [...rows].sort(
    (a, b) =>
      value(b) - value(a) ||
      days(b) - days(a) ||
      a.label.localeCompare(b.label) ||
      a.id.localeCompare(b.id),
  );
  let rank = 0;
  return sorted.map((r, i) => {
    const before = sorted[i - 1];
    if (!before || value(before) !== value(r) || days(before) !== days(r)) rank = i + 1;
    return { ...r, rank };
  });
}
/** Display eligibility never removes attendance from personal history or source metrics. */
export function visibleReportRows(type: ReportType, rows: ReportRow[]) {
  return type === 'me' || type === 'aos'
    ? rows
    : ranked(
        rows.filter((row) => row.points >= 1),
        type,
      );
}
function pax(facts: readonly ReportFact[], labels: ReadonlyMap<string, string>): ReportRow[] {
  const people = new Map<string, { row: ReportRow; dates: Set<string> }>();
  for (const f of facts)
    for (const id of new Set(f.userIds)) {
      const item = people.get(id) ?? {
        row: {
          id,
          label: labels.get(id) ?? id,
          points: 0,
          days: 0,
          attendanceCount: 0,
          cold: 0,
          rank: 0,
          regionalPoints: 0,
        },
        dates: new Set<string>(),
      };
      item.row.points += f.points;
      item.row.attendanceCount++;
      if (f.points > 0) item.dates.add(f.localDate);
      if (f.temperatureF <= 32) item.row.cold++;
      item.row.days = item.dates.size;
      if (!Number.isSafeInteger(item.row.points)) throw new Error('REPORT_TOO_LARGE');
      people.set(id, item);
    }
  return [...people.values()].map(({ row }) => ({ ...row, regionalPoints: row.points }));
}
export function buildCompetitionReport(
  type: ReportType,
  facts: readonly ReportFact[],
  labels: ReadonlyMap<string, string>,
  actor: string,
  aoId?: string,
  aoLabels: ReadonlyMap<string, string> = new Map(),
  completionThreshold = defaultChallengeThreshold,
) {
  const region = ranked(pax(facts, labels), 'leaderboard');
  const scoped = aoId ? facts.filter((f) => f.aoId === aoId) : facts;
  const aoTotal = aoId
    ? scoped.reduce((sum, f) => sum + f.points * new Set(f.userIds).size, 0)
    : undefined;
  let rows: ReportRow[];
  let personal: (ReportRow & { remaining: number }) | undefined;
  if (type === 'me') {
    const result = region.find((r) => r.id === actor) ?? {
      id: actor,
      label: labels.get(actor) ?? actor,
      points: 0,
      days: 0,
      attendanceCount: 0,
      cold: 0,
      rank: 0,
      regionalPoints: 0,
    };
    personal = { ...result, remaining: Math.max(0, completionThreshold - result.points) };
    rows = facts
      .filter((f) => f.userIds.includes(actor))
      .sort(
        (a, b) =>
          b.startAtUtc.getTime() - a.startAtUtc.getTime() || a.entryId.localeCompare(b.entryId),
      )
      .map((f) => ({
        id: f.entryId,
        label: aoLabels.get(f.aoId) ?? 'Former AO',
        points: f.points,
        days: 0,
        attendanceCount: 1,
        cold: f.temperatureF <= 32 ? 1 : 0,
        rank: 0,
        regionalPoints: 0,
        detail: `${displayWorkoutDate(f.localDate)} ${f.localStartTime} ${f.timezone} · ${f.temperatureF}°F`,
      }));
  } else if (type === 'aos') {
    const grouped = new Map<string, ReportRow>(
      [...aoLabels].map(([id, label]) => [
        id,
        { id, label, points: 0, days: 0, attendanceCount: 0, cold: 0, rank: 0, regionalPoints: 0 },
      ]),
    );
    for (const f of facts) {
      const r = grouped.get(f.aoId) ?? {
        id: f.aoId,
        label: aoLabels.get(f.aoId) ?? 'Former AO',
        points: 0,
        days: 0,
        attendanceCount: 0,
        cold: 0,
        rank: 0,
        regionalPoints: 0,
      };
      r.points += f.points * new Set(f.userIds).size;
      r.days++;
      r.attendanceCount += new Set(f.userIds).size;
      if (!Number.isSafeInteger(r.points)) throw new Error('REPORT_TOO_LARGE');
      grouped.set(f.aoId, r);
    }
    rows = ranked([...grouped.values()], type);
  } else {
    rows = ranked(
      pax(scoped, labels).map((r) => ({
        ...r,
        regionalPoints: region.find((p) => p.id === r.id)?.points ?? 0,
      })),
      type,
    );
  }
  if (aoTotal !== undefined && !Number.isSafeInteger(aoTotal)) throw new Error('REPORT_TOO_LARGE');
  return { rows, ...(personal ? { personal } : {}), ...(aoTotal !== undefined ? { aoTotal } : {}) };
}
export const reportHelp =
  'Reports: /yeti leaderboard (points), /yeti aos (AO standings), /yeti ao <AO name> (AO results), /yeti cold (entries at ≤32°F), and /yeti me (your results and entry history). Add season:<selector> to select a season, or ao:<AO-name> to scope cold counts. Reports are private. Share to channel posts only the reviewed page. Refresh gets current results.';
