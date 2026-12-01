import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { Db } from 'mongodb';
import { z } from 'zod';
import type { createAdminConfiguration } from '../modules/entry-ledger/admin-configuration.ts';
import { defaultScoringBands } from '../modules/entry-ledger/scoring.ts';
import { seasonInputSchema } from '../modules/entry-ledger/season-repository.ts';
import type { ChannelClient } from '../modules/workspace-foundation/channels.ts';
import { setupInputSchema, validateSetup } from '../modules/workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../modules/workspace-foundation/context.ts';

const seedSchema = setupInputSchema
  .extend({
    teamId: z.string().regex(/^T[A-Z0-9]+$/),
    adminUserId: z
      .string()
      .regex(/^U[A-Z0-9]+$/)
      .optional(),
    regionName: setupInputSchema.shape.regionName.default('Yeti Man sandbox'),
    timezone: setupInputSchema.shape.timezone.default('America/Chicago'),
    aos: z
      .array(
        setupInputSchema.shape.aos.element
          .extend({
            aoId: z.uuid().optional(),
            active: z.boolean().default(true),
            schedule: setupInputSchema.shape.aos.element.shape.schedule.default({
              sun: ['05:30'],
              mon: ['05:30'],
              tue: ['05:30'],
              wed: ['05:30'],
              thu: ['05:30'],
              fri: ['05:30'],
              sat: ['05:30'],
            }),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    scoringBands: setupInputSchema.shape.scoringBands.default(() =>
      defaultScoringBands.map((band) => ({ ...band })),
    ),
    automaticBackblastRepliesEnabled: z.boolean().default(false),
    seasons: z
      .array(
        z
          .object({
            selector: seasonInputSchema.shape.selector,
            label: seasonInputSchema.shape.label,
            startDate: seasonInputSchema.shape.startDate,
            endDate: seasonInputSchema.shape.endDate,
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
  const configuration = validateSetup({
    ...profile,
    aos: profile.aos.map((ao) => ({ ...ao, aoId: ao.aoId ?? randomUUID() })),
  });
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
  return { teamId: profile.teamId, adminUserId: profile.adminUserId, configuration, seasons };
}

export type DevSeed = ReturnType<typeof buildDevSeed>;
export type DevSeedResult = 'waiting-for-installation' | 'preserved-existing' | 'seeded';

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
  seed: DevSeed;
  db: Db;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  backend: ReturnType<typeof createAdminConfiguration>;
  channels(c: WorkspaceContext): Promise<ChannelClient>;
}) {
  let running: Promise<DevSeedResult> | undefined;
  async function apply(): Promise<DevSeedResult> {
    const installation = await options.db
      .collection<{
        _id: string;
        teamId: string;
        appId: string;
        active: boolean;
        installerUserId: string;
      }>('installations')
      .findOne(
        {
          _id: options.seed.teamId,
          teamId: options.seed.teamId,
          appId: options.appId,
          active: true,
        },
        { projection: { installerUserId: 1 } },
      );
    if (!installation) return 'waiting-for-installation';
    const installer = z
      .object({ installerUserId: z.string().regex(/^U[A-Z0-9]+$/) })
      .parse(installation);
    const c = await options.contexts.resolveWorkspaceContext({
      teamId: options.seed.teamId,
      actorUserId: options.seed.adminUserId ?? installer.installerUserId,
      appId: options.appId,
    });
    const before = await options.backend.load(c);
    if (before.configuration || before.seasons.length || before.scoringReadOnly)
      return 'preserved-existing';
    const configuration = await options.backend.prepare(
      c,
      options.seed.configuration,
      await options.channels(c),
    );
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
        error.message === 'CONFIGURATION_REVISION_CONFLICT' &&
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
