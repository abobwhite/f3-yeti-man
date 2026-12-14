import { z } from 'zod';
import { type ReportType, reportDefinitions } from './competition.ts';

export const automationSectionSchema = z
  .object({
    type: z.enum(['leaderboard', 'cold', 'aos', 'ao']),
    aoId: z.uuid().optional(),
    details: z
      .array(z.enum(['days', 'attendanceCount', 'entries', 'points']))
      .max(4)
      .default([]),
    rowLimit: z.number().int().min(1).max(20).default(20),
  })
  .superRefine((s, ctx) => {
    const definition = reportDefinitions[s.type];
    if (
      s.details.some((d) => !(definition.details as readonly string[]).includes(d)) ||
      new Set(s.details).size !== s.details.length
    )
      ctx.addIssue({ code: 'custom', message: 'Choose supported details.' });
    if ((s.type === 'ao' && !s.aoId) || (s.type === 'aos' && s.aoId))
      ctx.addIssue({ code: 'custom', message: 'Choose a supported AO scope.' });
  });
export const automationInputSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    seasonId: z.uuid(),
    channelId: z.string().regex(/^C[A-Z0-9]+$/),
    sections: z.array(automationSectionSchema).min(1).max(4),
    frequency: z.enum(['daily', 'weekly']),
    weekday: z.number().int().min(0).max(6).optional(),
    localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    timezone: z.string().refine((tz) => {
      try {
        if (/^[+-]/.test(tz)) return false;
        new Intl.DateTimeFormat('en', { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, 'Choose a valid IANA timezone.'),
    state: z.enum(['enabled', 'paused', 'archived']),
  })
  .superRefine((s, ctx) => {
    if (s.frequency === 'weekly' && s.weekday === undefined)
      ctx.addIssue({ code: 'custom', path: ['weekday'], message: 'Choose a weekday.' });
  });
export type AutomationInput = z.infer<typeof automationInputSchema>;
export type AutomationSection = z.infer<typeof automationSectionSchema>;
export type AutomatedReportType = Exclude<ReportType, 'me'>;
export type Schedule = Pick<AutomationInput, 'frequency' | 'weekday' | 'localTime' | 'timezone'>;
export type SeasonBounds = { startDate: string; endDate: string };
export function automationEligibility(
  definition: {
    input: { state: AutomationInput['state']; timezone: string };
    version: number;
    notBefore: Date;
    lastDueAt?: Date;
  },
  run: { version: number; scheduledAt: Date; occurrence: string },
  bounds: SeasonBounds,
  now: Date,
) {
  if (definition.input.state !== 'enabled') return 'AUTOMATION_PAUSED';
  if (run.scheduledAt > now) return 'AUTOMATION_NOT_DUE';
  if (definition.version !== run.version || run.scheduledAt < definition.notBefore)
    return 'AUTOMATION_CHANGED';
  if (definition.lastDueAt && run.scheduledAt < definition.lastDueAt)
    return 'AUTOMATION_SUPERSEDED';
  const date = localDate(now, definition.input.timezone);
  if (date < bounds.startDate) return 'AUTOMATION_SEASON_NOT_STARTED';
  if (date > bounds.endDate) return 'AUTOMATION_SEASON_ENDED';
  if (
    run.occurrence.slice(0, 10) < bounds.startDate ||
    run.occurrence.slice(0, 10) > bounds.endDate
  )
    return 'AUTOMATION_OUTSIDE_REVISED_SEASON';
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(at: number, timezone: string) {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timezone, f);
  }
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}
export function localDate(at: Date, timezone: string) {
  return wall(at.getTime(), timezone).slice(0, 10);
}
export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(`${date}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}
/** Earliest occurrence in a fold; first valid local minute after a gap. */
export function resolveLocalOccurrence(date: string, time: string, timezone: string): Date {
  const target = `${date}T${time}`;
  const base = Date.parse(`${target}:00Z`);
  if (!Number.isFinite(base)) throw new Error('SCHEDULE_DATE_INVALID');
  const offsets = new Set<number>();
  for (let t = base - 36 * 3600000; t <= base + 36 * 3600000; t += 3 * 3600000)
    offsets.add(Date.parse(`${wall(t, timezone)}:00Z`) - t);
  const exact = [...offsets].map((o) => base - o).filter((t) => wall(t, timezone) === target);
  if (exact.length) return new Date(Math.min(...exact));
  let chosen: { label: string; at: number } | undefined;
  for (let t = base - 36 * 3600000; t <= base + 36 * 3600000; t += 60000) {
    const label = wall(t, timezone);
    if (label >= target && (!chosen || label < chosen.label)) chosen = { label, at: t };
  }
  if (!chosen) throw new Error('SCHEDULE_DATE_INVALID');
  return new Date(chosen.at);
}
function eligibleDate(schedule: Schedule, bounds: SeasonBounds, date: string) {
  return (
    date >= bounds.startDate &&
    date <= bounds.endDate &&
    (schedule.frequency === 'daily' || new Date(`${date}T12:00Z`).getUTCDay() === schedule.weekday)
  );
}
export function occurrence(schedule: Schedule, date: string) {
  return {
    date,
    key: `${date}T${schedule.localTime}`,
    at: resolveLocalOccurrence(date, schedule.localTime, schedule.timezone),
  };
}
export function nextOccurrence(schedule: Schedule, bounds: SeasonBounds, after: Date) {
  let date = localDate(after, schedule.timezone);
  if (date < bounds.startDate) date = bounds.startDate;
  for (let i = 0; i < 8 && date <= bounds.endDate; i++, date = shiftDate(date, 1)) {
    if (!eligibleDate(schedule, bounds, date)) continue;
    const item = occurrence(schedule, date);
    if (item.at > after) return item;
  }
}
/** At most the latest eligible missed run, and never catch up after the local cutoff. */
export function dueOccurrence(
  schedule: Schedule,
  bounds: SeasonBounds,
  now: Date,
  notBefore: Date,
) {
  let date = localDate(now, schedule.timezone);
  if (date > bounds.endDate) return;
  for (let i = 0; i < 8 && date >= bounds.startDate; i++, date = shiftDate(date, -1)) {
    if (!eligibleDate(schedule, bounds, date)) continue;
    const item = occurrence(schedule, date);
    if (item.at <= now && item.at >= notBefore) return item;
  }
}
