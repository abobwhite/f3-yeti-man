import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { createAdminConfiguration } from '../modules/entry-ledger/admin-configuration.ts';
import { defaultScoringBands } from '../modules/entry-ledger/scoring.ts';
import { seasonInputSchema } from '../modules/entry-ledger/season-repository.ts';
import type { ChannelClient } from '../modules/workspace-foundation/channels.ts';
import {
  type SetupInput,
  setupInputSchema,
  validateSetup,
} from '../modules/workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../modules/workspace-foundation/context.ts';
import type { F3Directory } from '../modules/workspace-foundation/f3-nation/directory.ts';
import { f3Id } from '../modules/workspace-foundation/f3-nation/directory.ts';
import { validateScoringBands } from '../shared/scoring-bands.ts';

const seedSchema = z
  .object({
    teamId: z.string().regex(/^T[A-Z0-9]+$/),
    adminUserId: z
      .string()
      .regex(/^U[A-Z0-9]+$/)
      .optional(),
    f3NationRegionId: f3Id,
    f3NationApiKey: z.string().min(1).max(3000).optional(),
    timezone: setupInputSchema.shape.timezone.default('America/Chicago'),
    aos: z
      .array(
        z
          .object({
            f3NationAoId: f3Id,
            channelId: setupInputSchema.shape.aos.element.shape.channelId,
          })
          .strict(),
      )
      .min(1)
      .max(100),
    scoringBands: setupInputSchema.shape.scoringBands.default(() =>
      defaultScoringBands.map((b) => ({ ...b })),
    ),
    automaticBackblastRepliesEnabled: z.boolean().default(false),
    trustedF3BotUserId: setupInputSchema.shape.trustedF3BotUserId,
    seasons: z
      .array(
        z
          .object({
            selector: seasonInputSchema.shape.selector,
            label: seasonInputSchema.shape.label,
            startDate: seasonInputSchema.shape.startDate,
            endDate: seasonInputSchema.shape.endDate,
            scoringBands: setupInputSchema.shape.scoringBands.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(100)
      .optional(),
  })
  .strict();

export function requireLocalDevSeed(env: Readonly<Record<string, string | undefined>>) {
  let uri: URL;
  try {
    uri = new URL(env.MONGODB_URI ?? '');
  } catch {
    throw new Error('DEV_SEED_LOCAL_ONLY');
  }
  if (
    env.NODE_ENV === 'production' ||
    !['memory', 'docker'].includes(env.DEV_DB_MODE ?? '') ||
    uri.protocol !== 'mongodb:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(uri.hostname) ||
    uri.username ||
    uri.password
  )
    throw new Error('DEV_SEED_LOCAL_ONLY');
}

/** Defaults keep fresh ephemeral runs usable across year boundaries and host timezones. */
export function buildDevSeed(input: unknown, now = new Date()) {
  const profile = seedSchema.parse(input);
  if (
    new Set(profile.aos.map((a) => a.f3NationAoId)).size !== profile.aos.length ||
    new Set(profile.aos.map((a) => a.channelId)).size !== profile.aos.length
  )
    throw new Error('DUPLICATE_AO_OR_CHANNEL');
  validateScoringBands(profile.scoringBands);
  if (profile.automaticBackblastRepliesEnabled && !profile.trustedF3BotUserId)
    throw new Error('TRUSTED_F3_BOT_REQUIRED');
  const { f3NationApiKey, ...publicProfile } = profile;
  const configuration: SetupInput = {
    ...publicProfile,
    regionName: '',
    aos: profile.aos.map((a) => ({
      ...a,
      aoId: randomUUID(),
      name: '',
      active: true,
      schedule: {},
    })),
  };
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: configuration.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  const local = `${part('year')}-${part('month')}-${part('day')}`;
  const shifted = (days: number) =>
    new Date(Date.parse(`${local}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
  const seasons = (
    profile.seasons ?? [
      {
        selector: 'sandbox',
        label: 'Sandbox season',
        startDate: shifted(-90),
        endDate: shifted(90),
      },
    ]
  ).map((season) => ({
    ...seasonInputSchema.parse({ ...season, timezone: configuration.timezone }),
    scoringBands: [
      ...validateScoringBands(
        'scoringBands' in season && season.scoringBands
          ? season.scoringBands
          : profile.scoringBands,
      ),
    ],
    id: randomUUID(),
    version: 0,
    locked: false,
  }));
  if (
    new Set(seasons.map((s) => s.selector)).size !== seasons.length ||
    seasons.some((s, i) =>
      seasons
        .slice(i + 1)
        .some((other) => s.startDate <= other.endDate && s.endDate >= other.startDate),
    )
  )
    throw new Error('DEV_SEED_SEASON_OVERLAP');
  return {
    teamId: profile.teamId,
    adminUserId: profile.adminUserId,
    configuration,
    seasons,
    ...(f3NationApiKey ? { apiKey: f3NationApiKey } : {}),
  };
}

export type DevSeed = ReturnType<typeof buildDevSeed>;
export type DevSeedResult =
  | 'waiting-for-connection'
  | 'waiting-for-installation'
  | 'preserved-existing'
  | 'seeded';

export function loadDevSeed(
  env: Readonly<Record<string, string | undefined>>,
): DevSeed | undefined {
  if (!env.DEV_SEED_FILE) return undefined;
  requireLocalDevSeed(env);
  let content: string;
  try {
    if (statSync(env.DEV_SEED_FILE).size > 1_000_000) throw new Error();
    content = readFileSync(env.DEV_SEED_FILE, 'utf8');
  } catch {
    throw new Error('DEV_SEED_FILE_UNAVAILABLE: choose a readable JSON profile smaller than 1 MB.');
  }
  try {
    return buildDevSeed(JSON.parse(content));
  } catch {
    throw new Error(
      'DEV_SEED_PROFILE_INVALID: check the development seed example and configuration values.',
    );
  }
}

/** Local composition only: normal auth, Slack validation, revisions and shared-session writes apply. */
export function createDevConfigurationSeed(options: {
  ensureConnection?(context: WorkspaceContext): Promise<boolean>;
  seed: DevSeed;
  directory: F3Directory;
  installerFor(teamId: string): Promise<string | undefined>;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  backend: ReturnType<typeof createAdminConfiguration>;
  channels(c: WorkspaceContext): Promise<ChannelClient>;
}) {
  let running: Promise<DevSeedResult> | undefined;
  async function apply(): Promise<DevSeedResult> {
    const installer = await options.installerFor(options.seed.teamId);
    if (!installer) return 'waiting-for-installation';
    const c = await options.contexts.resolveWorkspaceContext({
      teamId: options.seed.teamId,
      actorUserId: options.seed.adminUserId ?? installer,
      appId: options.appId,
    });
    if (options.ensureConnection && !(await options.ensureConnection(c)))
      return 'waiting-for-connection';
    const before = await options.backend.load(c);
    if (before.configuration || before.seasons.length || before.scoringReadOnly)
      return 'preserved-existing';
    const catalog = await options.directory.region(
      options.seed.configuration.f3NationRegionId as number,
      c,
    );
    const mappings = options.seed.configuration.aos;
    if (mappings.some((m) => !catalog.aos.some((a) => a.id === m.f3NationAoId)))
      throw new Error('F3_AO_MAPPING_REQUIRED');
    const resolved = validateSetup({
      ...options.seed.configuration,
      regionName: catalog.name,
      aos: catalog.aos.map((a) => {
        const mapping = mappings.find((m) => m.f3NationAoId === a.id);
        if (!mapping) throw new Error('F3_AO_MAPPING_REQUIRED');
        return { ...mapping, name: a.name, schedule: a.schedule, active: true };
      }),
    });
    const configuration = await options.backend.prepare(c, resolved, await options.channels(c));
    try {
      await options.contexts.withAdminCommit(c, (session) =>
        options.backend.save(
          c,
          {
            configuration,
            seasons: options.seed.seasons,
            expectedRevision: 0,
            expectedSeasons: [],
          },
          session,
        ),
      );
    } catch (error) {
      // A concurrent seed or human confirmation wins; never replace it with this profile.
      if (
        error instanceof Error &&
        ['CONFIGURATION_REVISION_CONFLICT', 'INITIAL_SETUP_ALREADY_CONFIRMED'].includes(
          error.message,
        ) &&
        (await options.backend.load(c)).configuration
      )
        return 'preserved-existing';
      throw error;
    }
    return 'seeded';
  }
  return {
    apply() {
      if (!running)
        running = apply().finally(() => {
          running = undefined;
        });
      return running;
    },
  };
}
