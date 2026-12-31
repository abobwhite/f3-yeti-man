import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseChallengeThreshold } from '../../../shared/challenge-threshold.ts';
import { validateScoringBands } from '../../../shared/scoring-bands.ts';
import type { SetupInput } from '../configuration.ts';
import { f3Id } from '../f3-nation/directory.ts';
import { type AdminBackend, type AdminProposal, wizardSeasonSchema } from './types.ts';

export const steps = [
  'region',
  'aos',
  'seasons',
  'scoring',
  'integrations',
  'administrators',
  'review',
] as const;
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
  regionLocked: z.boolean().optional(),
  regionConnection: z
    .object({
      version: z.number().int().nonnegative(),
      connected: z.boolean(),
    })
    .optional(),
  adminsReviewed: z.boolean().default(false),
  mode: z.enum(['initial-setup', 'standalone', 'view-only']).default('initial-setup'),
  group: z.enum(['region', 'aos', 'seasons', 'scoring', 'integrations']).optional(),
  selectedSeasonId: z.uuid().optional(),
  backfillSeasonId: z.uuid().optional(),
  admins: z
    .object({ adminUserIds: z.array(z.string()), expectedRevision: z.number().int().nonnegative() })
    .optional(),
  route: z.object({
    step: z.enum([...steps, 'ao-editor', 'season-editor', 'band-editor']),
    id: z.uuid().optional(),
    page: z.number().int().nonnegative(),
  }),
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
          f3NationAoId: f3Id,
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
    downrangeChannelId: text.optional(),
  }),
});
export type Wizard = z.infer<typeof wizardSchema>;
export type Route = Wizard['route'];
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
    ...(snapshot.admins
      ? {
          admins: {
            adminUserIds: snapshot.admins.adminUserIds,
            expectedRevision: snapshot.admins.adminRevision,
          },
        }
      : {}),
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
        ? snapshot.seasons.map((s) => ({
            ...s,
            scoringBands: s.scoringBands ?? value.scoringBands,
          }))
        : [
            {
              id,
              selector: `season-${id}`,
              label: `${year}–${year + 1}`,
              startDate: `${year}-12-01`,
              endDate: `${year + 1}-02-${last}`,
              version: 0,
              locked: false,
              scoringBands: value.scoringBands,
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
      ...(value.downrangeChannelId !== undefined
        ? { downrangeChannelId: value.downrangeChannelId ?? '' }
        : {}),
    },
  });
}
const slackValue = z.object({
  value: text.nullable().optional(),
  selected_channel: text.nullable().optional(),
  selected_user: text.nullable().optional(),
  selected_date: text.nullable().optional(),
  selected_time: text.nullable().optional(),
  selected_users: z.array(text).optional(),
  selected_option: z.object({ value: text }).nullable().optional(),
});
export function mergeWizardValues(before: Wizard, raw: unknown): Wizard {
  const s = structuredClone(before);
  if (s.mode === 'view-only') return s;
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
    const ao = find(s.content.aos, s.route.id);
    set(ao, 'channelId', read('ao_channel'));
  }
  if (s.route.step === 'season-editor') {
    const season = find(s.content.seasons, s.route.id);
    if (!season.locked) {
      set(season, 'label', read('season_label'));
      set(season, 'startDate', read('season_start'));
      set(season, 'endDate', read('season_end'));
      const threshold = read('season_completion_threshold');
      if (threshold !== undefined) season.completionThreshold = parseChallengeThreshold(threshold);
    }
  }
  if (['scoring', 'band-editor'].includes(s.route.step) && !s.scoringReadOnly)
    for (const b of s.content.bands) {
      for (const k of ['minF', 'maxF', 'points'] as const) set(b, k, read(`band:${b.id}:${k}`));
    }
  if (s.route.step === 'integrations') {
    set(s.content, 'sourceUserId', read('source_user'));
    set(s.content, 'downrangeChannelId', read('downrange_channel'));
  }
  if (s.route.step === 'administrators' && s.admins) {
    const selected = values.admins?.value?.selected_users;
    if (selected) s.admins.adminUserIds = selected;
  }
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
    ...(s.group ? { group: s.group } : {}),
    ...(s.selectedSeasonId ? { selectedSeasonId: s.selectedSeasonId } : {}),
    ...(s.admins ? { admins: s.admins } : {}),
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
      ...(s.content.downrangeChannelId !== undefined
        ? { downrangeChannelId: s.content.downrangeChannelId || null }
        : {}),
      ...(s.content.sourceUserId ? { trustedF3BotUserId: s.content.sourceUserId } : {}),
    },
    seasons: s.content.seasons.map((season) => ({
      ...season,
      scoringBands:
        season.id === s.selectedSeasonId || (!s.selectedSeasonId && !season.scoringBands)
          ? s.content.bands.map((b) => ({
              minF: number(b.minF),
              maxF: number(b.maxF),
              points: number(b.points),
            }))
          : season.scoringBands,
    })),
  };
}
function validateStep(s: Wizard) {
  const c = s.content;
  if (s.route.step === 'region' && !c.f3NationRegionId) throw new Error('F3_REGION_REQUIRED');
  if (s.route.step === 'region' && !c.regionName.trim()) throw new Error('F3_CATALOG_CHANGED');
  if (s.route.step === 'ao-editor') {
    const a = find(c.aos, s.route.id);
    if (!a.f3NationAoId || !a.channelId)
      throw new Error('Choose a Slack channel for this F3 Nation App AO.');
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
  if (s.route.step === 'aos' && !c.aos.some((a) => a.active)) throw new Error('F3_NO_WORKOUT_AOS');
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
  if (s.route.step === 'administrators' && s.admins && !s.admins.adminUserIds.length)
    throw new Error('FINAL_ADMIN_REQUIRED');
  if (s.route.step === 'integrations' && c.replies && !c.sourceUserId)
    throw new Error('Choose the F3 Nation App user or turn automatic replies Off.');
}
export function applyWizardAction(before: Wizard, action: string, value?: string): Wizard {
  const s = structuredClone(before),
    c = s.content;
  if (['add_ao', 'remove_ao', 'restore_ao', 'add_workout', 'remove_workout'].includes(action))
    throw new Error('F3_DIRECTORY_READ_ONLY');
  const go = (step: Route['step'], id?: string) => {
    s.route = { step, page: 0, ...(id ? { id } : {}) };
  };
  switch (action) {
    case 'next':
      validateStep(s);
      if (s.route.step === 'administrators') s.adminsReviewed = true;
      if (s.route.step === 'scoring') {
        const selected = c.seasons.find((season) => season.id === s.selectedSeasonId);
        if (selected) selected.scoringBands = wizardProposal(s).configuration.scoringBands;
      }
      if (s.mode === 'standalone' && s.group === 'seasons' && s.route.step === 'scoring') {
        go('season-editor', s.selectedSeasonId);
        break;
      }
      if (
        s.mode !== 'initial-setup' &&
        (s.route.step === s.group || (s.route.step === 'season-editor' && s.group === 'seasons'))
      ) {
        go('review');
        break;
      }
      if (s.route.step === 'ao-editor') go('aos');
      else if (s.route.step === 'season-editor') go('seasons');
      else if (s.route.step === 'band-editor') go('scoring');
      else {
        if (s.route.step === 'seasons' && !s.selectedSeasonId)
          s.selectedSeasonId = c.seasons[0]?.id;
        go(steps[Math.min(steps.length - 1, steps.indexOf(s.route.step) + 1)]);
      }
      break;
    case 'back':
      if (s.route.step === 'scoring') {
        validateStep(s);
        const selected = c.seasons.find((season) => season.id === s.selectedSeasonId);
        if (selected) selected.scoringBands = wizardProposal(s).configuration.scoringBands;
      }
      if (s.mode === 'standalone' && s.route.step === 'scoring' && s.group === 'seasons') {
        go('season-editor', s.selectedSeasonId);
        break;
      }
      if (s.mode !== 'initial-setup' && s.route.step === s.group) break;
      if (s.mode !== 'initial-setup' && s.route.step === 'review' && s.group) {
        go(
          s.group === 'seasons' && c.seasons.some((season) => season.id === s.selectedSeasonId)
            ? 'season-editor'
            : s.group,
          c.seasons.some((season) => season.id === s.selectedSeasonId)
            ? s.selectedSeasonId
            : undefined,
        );
        break;
      }
      if (s.route.step === 'ao-editor') go('aos');
      else if (s.route.step === 'season-editor') go('seasons');
      else if (s.route.step === 'band-editor') go('scoring');
      else go(steps[Math.max(0, steps.indexOf(s.route.step) - 1)]);
      break;
    case 'edit_ao':
      if (s.route.step !== 'aos') throw new Error('WRONG_STEP');
      find(c.aos, value);
      go('ao-editor', value);
      break;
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
        scoringBands: wizardProposal(s).configuration.scoringBands,
      });
      if (s.mode === 'standalone') s.selectedSeasonId = id;
      go('season-editor', id);
      break;
    }
    case 'edit_season': {
      if (s.route.step !== 'seasons') throw new Error('WRONG_STEP');
      const season = find(c.seasons, value);
      if (s.mode === 'standalone') {
        s.selectedSeasonId = season.id;
        s.scoringReadOnly = season.locked;
        c.bands = (season.scoringBands ?? wizardProposal(s).configuration.scoringBands).map(
          (b) => ({
            id: randomUUID(),
            minF: String(b.minF),
            maxF: String(b.maxF),
            points: String(b.points),
          }),
        );
      }
      go('season-editor', value);
      break;
    }
    case 'remove_current_season': {
      if (s.route.step !== 'season-editor' || s.mode !== 'standalone')
        throw new Error('WRONG_STEP');
      const season = find(c.seasons, s.route.id);
      if (season.locked) throw new Error('SEASON_LOCKED');
      if (c.seasons.length === 1) throw new Error('SEASON_REQUIRED');
      c.seasons = c.seasons.filter((item) => item.id !== season.id);
      go('review');
      break;
    }
    case 'remove_season':
      if (s.route.step !== 'seasons') throw new Error('WRONG_STEP');
      if (find(c.seasons, value).locked) throw new Error('SEASON_LOCKED');
      c.seasons = c.seasons.filter((x) => x.id !== value);
      if (s.mode === 'standalone') {
        s.selectedSeasonId = value;
        go('review');
      }
      break;
    case 'season_scoring': {
      if (s.route.step !== 'season-editor') throw new Error('WRONG_STEP');
      const season = find(c.seasons, s.route.id);
      s.selectedSeasonId = season.id;
      c.bands = (season.scoringBands ?? wizardProposal(s).configuration.scoringBands).map((b) => ({
        id: randomUUID(),
        minF: String(b.minF),
        maxF: String(b.maxF),
        points: String(b.points),
      }));
      s.scoringReadOnly = season.locked;
      go('scoring');
      break;
    }
    case 'select_scoring_season': {
      if (s.route.step !== 'scoring') throw new Error('WRONG_STEP');
      validateStep(s);
      const previous = c.seasons.find((season) => season.id === s.selectedSeasonId);
      if (previous) previous.scoringBands = wizardProposal(s).configuration.scoringBands;
      const season = find(c.seasons, value);
      s.selectedSeasonId = season.id;
      c.bands = (season.scoringBands ?? wizardProposal(s).configuration.scoringBands).map((b) => ({
        id: randomUUID(),
        minF: String(b.minF),
        maxF: String(b.maxF),
        points: String(b.points),
      }));
      s.scoringReadOnly = season.locked;
      s.route.page = 0;
      break;
    }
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
      s.route = { step: 'scoring', page: 0 };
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
      s.route.page = 0; // Old pagination buttons refresh the complete list.
      break;
    }
    default:
      throw new Error('UNKNOWN_WIZARD_ACTION');
  }
  return wizardSchema.parse(s);
}
