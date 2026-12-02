import { quarterHours } from '../../../shared/clock-times.ts';

export { quarterHours };

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { validateScoringBands } from '../../../shared/scoring-bands.ts';
import type { SetupInput } from '../configuration.ts';
import { f3Id } from '../f3-nation/directory.ts';
import { type AdminBackend, type AdminProposal, wizardSeasonSchema } from './types.ts';

export const steps = ['region', 'aos', 'seasons', 'scoring', 'integrations', 'review'] as const;
export const days = [
  ['mon', 'Monday'],
  ['tue', 'Tuesday'],
  ['wed', 'Wednesday'],
  ['thu', 'Thursday'],
  ['fri', 'Friday'],
  ['sat', 'Saturday'],
  ['sun', 'Sunday'],
] as const;
export const timezones = [
  { value: 'America/New_York', label: 'Eastern Time (New York)' },
  { value: 'America/Chicago', label: 'Central Time (Chicago)' },
  { value: 'America/Denver', label: 'Mountain Time (Denver)' },
  { value: 'America/Phoenix', label: 'Arizona Time (Phoenix)' },
  { value: 'America/Los_Angeles', label: 'Pacific Time (Los Angeles)' },
  { value: 'America/Anchorage', label: 'Alaska Time (Anchorage)' },
  { value: 'America/Adak', label: 'Aleutian Time (Adak)' },
  { value: 'Pacific/Honolulu', label: 'Hawaii Time (Honolulu)' },
  { value: 'America/Puerto_Rico', label: 'Atlantic Time (Puerto Rico)' },
  { value: 'Pacific/Guam', label: 'Chamorro Time (Guam)' },
  { value: 'Pacific/Pago_Pago', label: 'Samoa Time (American Samoa)' },
];
const text = z.string().max(3000);
const workoutSchema = z.object({ id: z.uuid(), day: text, time: text });
export const wizardSchema = z.object({
  route: z.object({
    step: z.enum([...steps, 'ao-editor', 'season-editor', 'band-editor']),
    id: z.uuid().optional(),
    page: z.number().int().nonnegative(),
  }),
  f3DirectoryEnabled: z.boolean().optional(),
  f3DirectoryAvailable: z.boolean().optional(),
  expectedRevision: z.number().int().nonnegative(),
  expectedSeasons: z.array(z.object({ id: z.uuid(), version: z.number().int().positive() })),
  scoringReadOnly: z.boolean(),
  content: z.object({
    regionName: text,
    f3NationRegionId: f3Id.optional(),
    timezone: text,
    aos: z
      .array(
        z.object({
          id: z.uuid(),
          name: text,
          f3NationAoId: f3Id.optional(),
          channelId: text,
          active: z.boolean(),
          persisted: z.boolean().default(false),
          workouts: z.array(workoutSchema),
        }),
      )
      .max(100),
    seasons: z.array(wizardSeasonSchema),
    bands: z.array(z.object({ id: z.uuid(), minF: text, maxF: text, points: text })),
    replies: z.boolean(),
    sourceUserId: text,
  }),
});
export type Wizard = z.infer<typeof wizardSchema>;
export type Route = Wizard['route'];
export const pageSize = 4;
export function initialWizard(
  snapshot: Awaited<ReturnType<AdminBackend['load']>>,
  suggested: SetupInput,
  now = new Date(),
): Wizard {
  const value = snapshot.configuration ?? suggested;
  const year = now.getUTCFullYear(),
    last = new Date(Date.UTC(year + 1, 2, 0)).getUTCDate();
  const id = randomUUID();
  return wizardSchema.parse({
    route: { step: 'region', page: 0 },
    expectedRevision: snapshot.configuration?.revision ?? 0,
    expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
    scoringReadOnly: snapshot.scoringReadOnly,
    content: {
      regionName: value.regionName,
      ...(value.f3NationRegionId ? { f3NationRegionId: value.f3NationRegionId } : {}),
      timezone: value.timezone,
      aos: snapshot.configuration
        ? value.aos.map((a) => ({
            id: a.aoId,
            name: a.name,
            ...(a.f3NationAoId ? { f3NationAoId: a.f3NationAoId } : {}),
            channelId: a.channelId,
            active: a.active,
            persisted: true,
            workouts: Object.entries(a.schedule).flatMap(([day, times]) =>
              (times ?? []).map((time) => ({ id: randomUUID(), day, time })),
            ),
          }))
        : [],
      seasons: snapshot.seasons.length
        ? snapshot.seasons
        : [
            {
              id,
              selector: `season-${id}`,
              label: `${year}–${year + 1}`,
              startDate: `${year}-12-01`,
              endDate: `${year + 1}-02-${last}`,
              version: 0,
              locked: false,
            },
          ],
      bands: value.scoringBands.map((b) => ({
        id: randomUUID(),
        minF: String(b.minF),
        maxF: String(b.maxF),
        points: String(b.points),
      })),
      replies: value.automaticBackblastRepliesEnabled,
      sourceUserId: value.trustedF3BotUserId ?? '',
    },
  });
}
const slackValue = z.object({
  value: text.nullable().optional(),
  selected_channel: text.nullable().optional(),
  selected_user: text.nullable().optional(),
  selected_date: text.nullable().optional(),
  selected_time: text.nullable().optional(),
  selected_option: z.object({ value: text }).nullable().optional(),
});
export function mergeWizardValues(before: Wizard, raw: unknown): Wizard {
  const s = structuredClone(before);
  const values = z.record(z.string(), z.record(z.string(), slackValue)).parse(raw);
  const read = (block: string, action = 'value') => {
    const v = values[block]?.[action];
    return v
      ? (v.selected_option?.value ??
          v.selected_channel ??
          v.selected_user ??
          v.selected_date ??
          v.selected_time ??
          v.value ??
          '')
      : undefined;
  };
  const set = (obj: Record<string, unknown>, key: string, value: string | undefined) => {
    if (value !== undefined) obj[key] = value;
  };
  if (s.route.step === 'region') {
    if (!s.f3DirectoryEnabled) set(s.content, 'regionName', read('region_name'));
    const external = read('f3_region', 'wizard_field_region');
    if (external !== undefined) s.content.f3NationRegionId = f3Id.parse(Number(external));
    const tz = read('timezone');
    if (tz !== undefined) {
      if (!timezones.some((t) => t.value === tz) && tz !== before.content.timezone)
        throw new Error('Choose a listed timezone.');
      s.content.timezone = tz;
    }
  }
  if (s.route.step === 'ao-editor') {
    let ao = find(s.content.aos, s.route.id);
    const legacyId = read('ao_legacy');
    if (legacyId) {
      const old = find(s.content.aos, legacyId);
      if (!ao.f3NationAoId || ao.persisted || old.active || old.f3NationAoId || !old.persisted)
        throw new Error('F3_AO_IDENTITY_CONFLICT');
      const currentId = ao.id;
      ao = { ...ao, id: old.id, channelId: old.channelId, persisted: true };
      s.content.aos = s.content.aos.filter((a) => a.id !== currentId && a.id !== old.id).concat(ao);
      s.route.id = ao.id;
    }
    if (!s.content.f3NationRegionId) set(ao, 'name', read('ao_name'));
    if (!legacyId) set(ao, 'channelId', read('ao_channel'));
    for (const w of s.content.f3NationRegionId ? [] : ao.workouts) {
      const d = read(`workout:${w.id}`, 'wizard_field_day'),
        t = read(`workout:${w.id}`, 'wizard_field_time');
      if (d !== undefined) {
        if (!days.some((x) => x[0] === d)) throw new Error('Choose a weekday.');
        w.day = d;
      }
      if (t !== undefined) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t))
          throw new Error('Choose a valid HH:mm start time.');
        w.time = t;
      }
    }
  }
  if (s.route.step === 'season-editor') {
    const season = find(s.content.seasons, s.route.id);
    if (!season.locked) {
      set(season, 'label', read('season_label'));
      set(season, 'startDate', read('season_start'));
      set(season, 'endDate', read('season_end'));
    }
  }
  if (['scoring', 'band-editor'].includes(s.route.step) && !s.scoringReadOnly)
    for (const b of s.content.bands) {
      for (const k of ['minF', 'maxF', 'points'] as const) set(b, k, read(`band:${b.id}:${k}`));
    }
  if (s.route.step === 'integrations') set(s.content, 'sourceUserId', read('source_user'));
  return wizardSchema.parse(s);
}
function find<T extends { id: string }>(items: T[], id: string | undefined): T {
  const item = items.find((x) => x.id === id);
  if (!item) throw new Error('ITEM_NOT_FOUND');
  return item;
}
function number(value: string): number {
  if (!/^-?\d+$/.test(value.trim()))
    throw new Error('Enter a whole number in every scoring field.');
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error('Scoring number is too large.');
  return n;
}
export function wizardProposal(s: Wizard): AdminProposal {
  return {
    expectedRevision: s.expectedRevision,
    expectedSeasons: s.expectedSeasons,
    configuration: {
      regionName: s.content.regionName.trim(),
      ...(s.content.f3NationRegionId ? { f3NationRegionId: s.content.f3NationRegionId } : {}),
      timezone: s.content.timezone,
      aos: s.content.aos.map((a) => ({
        aoId: a.id,
        name: a.name.trim(),
        ...(a.f3NationAoId ? { f3NationAoId: a.f3NationAoId } : {}),
        channelId: a.channelId,
        active: a.active,
        schedule: Object.fromEntries(
          days
            .map(([day]) => [day, a.workouts.filter((w) => w.day === day).map((w) => w.time)])
            .filter(([, times]) => times.length),
        ),
      })),
      scoringBands: s.content.bands.map((b) => ({
        minF: number(b.minF),
        maxF: number(b.maxF),
        points: number(b.points),
      })),
      automaticBackblastRepliesEnabled: s.content.replies,
      ...(s.content.sourceUserId ? { trustedF3BotUserId: s.content.sourceUserId } : {}),
    },
    seasons: s.content.seasons,
  };
}
function validateStep(s: Wizard) {
  const c = s.content;
  if (s.route.step === 'region' && s.f3DirectoryEnabled && !c.f3NationRegionId)
    throw new Error('F3_REGION_REQUIRED');
  if (s.route.step === 'region' && !c.regionName.trim())
    throw new Error('Region name is required.');
  if (s.route.step === 'ao-editor') {
    const a = find(c.aos, s.route.id);
    if (!a.name.trim() || !a.channelId || (!c.f3NationRegionId && !a.workouts.length))
      throw new Error('Enter an AO name, channel and at least one workout.');
    if (new Set(a.workouts.map((w) => `${w.day}:${w.time}`)).size !== a.workouts.length)
      throw new Error('Duplicate workout day and start time.');
  }
  if (s.route.step === 'aos')
    for (const ao of c.aos.filter((a) => a.active))
      validateStep({ ...s, route: { step: 'ao-editor', id: ao.id, page: 0 } });
  if (s.route.step === 'seasons') {
    for (const season of c.seasons)
      validateStep({ ...s, route: { step: 'season-editor', id: season.id, page: 0 } });
    for (const [i, season] of c.seasons.entries())
      for (const other of c.seasons.slice(i + 1))
        if (season.startDate <= other.endDate && season.endDate >= other.startDate)
          throw new Error('Season dates overlap.');
  }
  if (s.route.step === 'aos' && !c.aos.some((a) => a.active))
    throw new Error('Add at least one AO.');
  if (s.route.step === 'season-editor') {
    const season = find(c.seasons, s.route.id);
    if (
      !season.label.trim() ||
      !z.iso.date().safeParse(season.startDate).success ||
      !z.iso.date().safeParse(season.endDate).success ||
      season.startDate > season.endDate
    )
      throw new Error('Enter a season label and valid start/end dates.');
  }
  if (s.route.step === 'seasons' && !c.seasons.length) throw new Error('Add at least one season.');
  if (s.route.step === 'band-editor') {
    const b = find(c.bands, s.route.id);
    const min = number(b.minF),
      max = number(b.maxF),
      points = number(b.points);
    if (min < -40 || max > 120 || min > max || points < 0)
      throw new Error('Check this scoring band’s bounds and nonnegative points.');
  }
  if (s.route.step === 'scoring')
    validateScoringBands(wizardProposal(s).configuration.scoringBands);
  if (s.route.step === 'integrations' && c.replies && !c.sourceUserId)
    throw new Error('Choose the F3 Nation app user or turn automatic replies Off.');
}
export function applyWizardAction(before: Wizard, action: string, value?: string): Wizard {
  const s = structuredClone(before),
    c = s.content;
  if (
    c.f3NationRegionId &&
    ['add_ao', 'remove_ao', 'restore_ao', 'add_workout', 'remove_workout'].includes(action)
  )
    throw new Error('F3_DIRECTORY_READ_ONLY');
  const go = (step: Route['step'], id?: string) => {
    s.route = { step, page: 0, ...(id ? { id } : {}) };
  };
  switch (action) {
    case 'link_f3':
      if (s.route.step !== 'region' || !s.f3DirectoryAvailable || c.f3NationRegionId)
        throw new Error('WRONG_STEP');
      s.f3DirectoryEnabled = true;
      break;
    case 'next':
      validateStep(s);
      if (s.route.step === 'ao-editor') go('aos');
      else if (s.route.step === 'season-editor') go('seasons');
      else if (s.route.step === 'band-editor') go('scoring');
      else go(steps[Math.min(steps.length - 1, steps.indexOf(s.route.step) + 1)]);
      break;
    case 'back':
      if (s.route.step === 'ao-editor') go('aos');
      else if (s.route.step === 'season-editor') go('seasons');
      else if (s.route.step === 'band-editor') go('scoring');
      else go(steps[Math.max(0, steps.indexOf(s.route.step) - 1)]);
      break;
    case 'add_ao': {
      if (s.route.step !== 'aos') throw new Error('WRONG_STEP');
      const id = randomUUID();
      c.aos.push({ id, name: '', channelId: '', active: true, persisted: false, workouts: [] });
      go('ao-editor', id);
      break;
    }
    case 'edit_ao':
      if (s.route.step !== 'aos') throw new Error('WRONG_STEP');
      find(c.aos, value);
      go('ao-editor', value);
      break;
    case 'remove_ao':
      if (s.route.step !== 'aos') throw new Error('WRONG_STEP');
      {
        const ao = find(c.aos, value);
        if (ao.persisted) ao.active = false;
        else c.aos = c.aos.filter((a) => a.id !== value);
      }
      break;
    case 'restore_ao':
      if (s.route.step !== 'aos') throw new Error('WRONG_STEP');
      find(c.aos, value).active = true;
      break;
    case 'add_workout':
      if (s.route.step !== 'ao-editor') throw new Error('WRONG_STEP');
      find(c.aos, s.route.id).workouts.push({ id: randomUUID(), day: 'mon', time: '05:30' });
      s.route.page = Math.floor((find(c.aos, s.route.id).workouts.length - 1) / pageSize);
      break;
    case 'remove_workout': {
      if (s.route.step !== 'ao-editor') throw new Error('WRONG_STEP');
      const a = find(c.aos, s.route.id);
      find(a.workouts, value);
      a.workouts = a.workouts.filter((w) => w.id !== value);
      break;
    }
    case 'add_season': {
      if (s.route.step !== 'seasons') throw new Error('WRONG_STEP');
      const id = randomUUID();
      c.seasons.push({
        id,
        selector: `season-${id}`,
        label: '',
        startDate: '',
        endDate: '',
        version: 0,
        locked: false,
      });
      go('season-editor', id);
      break;
    }
    case 'edit_season':
      if (s.route.step !== 'seasons') throw new Error('WRONG_STEP');
      find(c.seasons, value);
      go('season-editor', value);
      break;
    case 'remove_season':
      if (s.route.step !== 'seasons') throw new Error('WRONG_STEP');
      if (find(c.seasons, value).locked) throw new Error('SEASON_LOCKED');
      c.seasons = c.seasons.filter((x) => x.id !== value);
      break;
    case 'edit_band':
      if (s.route.step !== 'scoring') throw new Error('WRONG_STEP');
      if (s.scoringReadOnly) throw new Error('SCORING_HISTORY_READ_ONLY');
      find(c.bands, value);
      go('band-editor', value);
      break;
    case 'add_band':
      if (s.route.step !== 'scoring') throw new Error('WRONG_STEP');
      if (s.scoringReadOnly) throw new Error('SCORING_HISTORY_READ_ONLY');
      c.bands.push({ id: randomUUID(), minF: '', maxF: '', points: '' });
      s.route = { step: 'scoring', page: Math.floor((c.bands.length - 1) / pageSize) };
      break;
    case 'remove_band':
      if (s.route.step !== 'scoring') throw new Error('WRONG_STEP');
      if (s.scoringReadOnly) throw new Error('SCORING_HISTORY_READ_ONLY');
      find(c.bands, value);
      c.bands = c.bands.filter((x) => x.id !== value);
      break;
    case 'toggle_replies':
      if (s.route.step !== 'integrations') throw new Error('WRONG_STEP');
      c.replies = !c.replies;
      break;
    case 'page_previous':
    case 'page_next':
    case 'page': {
      const page = Number(value);
      if (!Number.isInteger(page) || page < 0) throw new Error('INVALID_PAGE');
      s.route.page = page;
      break;
    }
    default:
      throw new Error('UNKNOWN_WIZARD_ACTION');
  }
  return wizardSchema.parse(s);
}
