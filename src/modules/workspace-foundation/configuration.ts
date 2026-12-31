import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { scoringBandSchema, validateScoringBands } from '../../shared/scoring-bands.ts';
import {
  type ChannelClient,
  ChannelInvitationRequired,
  type LocalChannel,
  requirePublicLocalChannel,
  requirePublicLocalDestination,
} from './channels.ts';
import {
  ConfigurationChannelIssues,
  isChannelAccessFailure,
} from './configuration-channel-errors.ts';
import { configurationChange, establishesMapping } from './configuration-rules.ts';
import {
  assertAutomationContext,
  assertWorkspaceContext,
  type WorkspaceContext,
} from './context.ts';
import { createF3NationClient } from './f3-nation/client.ts';
import { configurationStorage, validateLinkedSetup } from './f3-nation/configuration.ts';
import { createF3Directory, type F3Directory, f3Id } from './f3-nation/directory.ts';
import { requireMember } from './members.ts';
import { createScoringPolicyProposals, proposedPolicySchema } from './scoring-policies.ts';

const slackId = z.string().regex(/^[A-Z][A-Z0-9]+$/);
const slot = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const scheduleSchema = z.partialRecord(
  z.enum(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']),
  z.array(slot).min(1),
);
const aoSchema = z.object({
  aoId: z.string().uuid(),
  name: z.string().trim().min(1).max(300),
  f3NationAoId: f3Id.optional(),
  channelId: slackId,
  schedule: scheduleSchema,
  active: z.boolean(),
});
export const setupInputSchema = z.object({
  regionName: z.string().trim().min(1).max(300),
  f3NationRegionId: f3Id.optional(),
  timezone: z.string().min(1),
  aos: z.array(aoSchema).min(1).max(100),
  scoringBands: z.array(scoringBandSchema).min(1),
  automaticBackblastRepliesEnabled: z.boolean(),
  trustedF3BotUserId: slackId.optional(),
  downrangeChannelId: slackId.nullable().optional(),
});
export type SetupInput = z.infer<typeof setupInputSchema>;

const configurationSchema = setupInputSchema.extend({
  f3NationRegionId: f3Id,
  aos: z
    .array(aoSchema.extend({ f3NationAoId: f3Id }))
    .min(1)
    .max(100),
  _id: slackId,
  teamId: slackId,
  regionId: z.string().uuid(),
  revision: z.number().int().positive(),
  scoringPolicyId: z.string().uuid(),
  scoringPolicyRevision: z.number().int().positive(),
  confirmedBy: slackId,
  confirmedAt: z.date(),
  fence: z.number().int().nonnegative(),
  scoringUpdate: z
    .object({
      operationId: z.uuid(),
      desiredPolicyId: z.uuid(),
      desiredPolicyRevision: z.number().int().positive(),
      status: z.enum(['staging', 'staged', 'publishing', 'error']),
    })
    .optional(),
});
export type EntryScoringReview = {
  seasonId: string;
  scoringPolicyId: string;
  scoringPolicyRevision: number;
};
export type ReadyConfiguration = z.infer<typeof configurationSchema> & {
  entryScoring?: EntryScoringReview;
  seasonScoringResolved?: boolean;
};
const storedConfigurationSchema = configurationSchema.extend({
  regionName: z.string().optional(),
  aos: z
    .array(aoSchema.extend({ f3NationAoId: f3Id }).partial({ name: true, schedule: true }))
    .min(1)
    .max(100),
});
const configurationRevisionSchema = z.object({
  teamId: slackId,
  regionId: z.uuid(),
  revision: z.number().int().positive(),
  actorUserId: slackId,
  committedAt: z.date(),
  before: configurationSchema.nullable(),
  after: configurationSchema,
});

type AdminBoundary = {
  assertActive(context: WorkspaceContext, session?: ClientSession): Promise<unknown>;
  requireAdmin(context: WorkspaceContext, session?: ClientSession): Promise<void>;
  withAdminCommit<T>(
    context: WorkspaceContext,
    action: (session: ClientSession) => Promise<T>,
  ): Promise<T>;
};

function validTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function validateSetup(input: unknown): SetupInput {
  const value = setupInputSchema.parse(input);
  if (!value.f3NationRegionId) throw new Error('F3_REGION_REQUIRED');
  if (value.aos.some((a) => !a.f3NationAoId)) throw new Error('F3_AO_MAPPING_REQUIRED');
  if (value.trustedF3BotUserId === undefined) delete value.trustedF3BotUserId;
  if (value.downrangeChannelId === undefined) delete value.downrangeChannelId;
  if (value.downrangeChannelId && value.aos.some((ao) => ao.channelId === value.downrangeChannelId))
    throw new Error('DOWNRANGE_CHANNEL_IS_AO');
  if (!validTimezone(value.timezone)) throw new Error('REGION_TIMEZONE_INVALID');
  if (!value.aos.some((ao) => ao.active)) throw new Error('ACTIVE_AO_REQUIRED');
  if (
    new Set(value.aos.map((ao) => ao.aoId)).size !== value.aos.length ||
    new Set(value.aos.map((ao) => ao.channelId)).size !== value.aos.length
  ) {
    throw new Error('DUPLICATE_AO_OR_CHANNEL');
  }
  for (const ao of value.aos) {
    for (const slots of Object.values(ao.schedule)) {
      if (slots && new Set(slots).size !== slots.length)
        throw new Error('DUPLICATE_AO_SCHEDULE_SLOT');
    }
  }
  validateScoringBands(value.scoringBands);
  if (value.automaticBackblastRepliesEnabled && !value.trustedF3BotUserId) {
    throw new Error('TRUSTED_F3_BOT_REQUIRED');
  }
  return value;
}

export async function provisionConfigurationIndexes(db: Db): Promise<void> {
  await db
    .collection('regionConfigurations')
    .createIndexes([{ key: { teamId: 1, regionId: 1 }, unique: true }]);
  await db
    .collection('configurationDrafts')
    .createIndexes([{ key: { teamId: 1, regionId: 1, actorUserId: 1, expiresAt: -1 } }]);
  await db
    .collection('configurationRevisions')
    .createIndexes([{ key: { teamId: 1, regionId: 1, revision: 1 }, unique: true }]);
  await db
    .collection('scoringPolicies')
    .createIndexes([{ key: { teamId: 1, regionId: 1, revision: 1 }, unique: true }]);
}

export function createConfigurationProvider(
  db: Db,
  admin: AdminBoundary,
  now = () => new Date(),
  directory: F3Directory = createF3Directory(createF3NationClient()),
  defaultAutomaticBackblastReplies = true,
) {
  let connectionGuard:
    | ((context: WorkspaceContext, regionId: number, session?: ClientSession) => Promise<unknown>)
    | undefined;
  const configs = db.collection<z.infer<typeof storedConfigurationSchema>>('regionConfigurations');
  const policies = db.collection<{
    _id: string;
    teamId: string;
    regionId: string;
    revision: number;
    bands: SetupInput['scoringBands'];
    confirmedBy: string;
    confirmedAt: Date;
  }>('scoringPolicies');
  let seasonCheck:
    | ((context: WorkspaceContext, session?: ClientSession) => Promise<boolean>)
    | undefined;

  async function storedConfiguration(context: WorkspaceContext, session?: ClientSession) {
    assertWorkspaceContext(context);
    await admin.assertActive(context, session);
    const raw = await configs.findOne(
      { _id: context.teamId, teamId: context.teamId, regionId: context.regionId },
      { session },
    );
    if (raw === null) return undefined;
    if (!raw.f3NationRegionId) return undefined;
    return storedConfigurationSchema.parse(raw);
  }

  async function rawConfiguration(context: WorkspaceContext, session?: ClientSession) {
    const stored = await storedConfiguration(context, session);
    if (!stored) return undefined;
    await connectionGuard?.(context, stored.f3NationRegionId, session);
    if (!directory) throw new Error('F3_API_UNAVAILABLE');
    const catalog = await directory.region(stored.f3NationRegionId, context);
    return configurationSchema.parse({
      ...stored,
      regionName: catalog.name,
      aos: stored.aos.map((a) => {
        const official = catalog.aos.find((o) => o.id === a.f3NationAoId);
        return {
          ...a,
          name: official?.name ?? `F3 AO #${a.f3NationAoId}`,
          schedule: official?.schedule ?? {},
          active: a.active && !!official,
        };
      }),
    });
  }

  async function status(context: WorkspaceContext, session?: ClientSession) {
    let config: ReadyConfiguration | undefined;
    try {
      config = await rawConfiguration(context, session);
    } catch (error) {
      if (!(error instanceof Error) || !/^(F3_|REGIONAL_|REGION_)/.test(error.message)) throw error;
      return {
        ready: false,
        missingSettings: [
          /^(REGIONAL_|REGION_)/.test(error.message)
            ? 'F3 Nation App regional API key (open Region settings to update it)'
            : 'F3 Nation App directory unavailable; retry configuration',
        ],
        configurationRevision: undefined,
        warnings: [],
      };
    }
    const missingSettings: string[] = [];
    if (!config) {
      missingSettings.push(
        'F3 Nation App region, regional API key, and timezone',
        'F3 Nation App workout AOs and Slack channel mappings',
        'Scoring bands',
        'Automatic Backblast replies review',
      );
    } else {
      if (!config.regionName.trim() || !validTimezone(config.timezone))
        missingSettings.push('F3 Nation App region and timezone');
      if (!config.aos.some((ao) => ao.active))
        missingSettings.push('F3 Nation App workout AOs and Slack channel mappings');
      {
        const catalog = await directory.region(config.f3NationRegionId, context);
        if (catalog.aos.some((a) => !config.aos.some((m) => m.active && m.f3NationAoId === a.id)))
          missingSettings.push('Slack channel mappings for all F3 Nation App AOs');
      }
      try {
        validateScoringBands(config.scoringBands);
      } catch {
        missingSettings.push('Scoring bands');
      }
      if (config.automaticBackblastRepliesEnabled && !config.trustedF3BotUserId)
        missingSettings.push('Verified F3 app/bot identity');
    }
    if (!seasonCheck || !(await seasonCheck(context, session)))
      missingSettings.push('Competition start/end dates');
    return {
      ready: missingSettings.length === 0,
      missingSettings,
      configurationRevision: config?.revision,
      warnings: config?.scoringUpdate
        ? [
            `Scoring update ${config.scoringUpdate.operationId}: ${config.scoringUpdate.status}. Showing the last published scores while the update is pending; changes are fenced.`,
          ]
        : [],
    };
  }

  let historyCheck:
    | ((context: WorkspaceContext, session: ClientSession) => Promise<boolean>)
    | undefined;
  async function prepareConfiguration(
    context: WorkspaceContext,
    input: unknown,
    client: ChannelClient,
  ) {
    assertWorkspaceContext(context);
    await admin.requireAdmin(context);
    const value = validateSetup(input);
    if (value.f3NationRegionId) {
      if (!directory) throw new Error('F3_API_UNAVAILABLE');
      validateLinkedSetup(value, await directory.region(value.f3NationRegionId, context));
    }
    await requireMember(context, context.actorUserId, client, admin.assertActive);
    const prior = await rawConfiguration(context);
    const invitations: LocalChannel[] = [];
    const unavailable: string[] = [];
    for (const ao of value.aos) {
      const old = prior?.aos.find((a) => a.aoId === ao.aoId);
      const establishing = establishesMapping(old, ao);
      if (!ao.active && !establishing) continue;
      try {
        if (establishing)
          await requirePublicLocalDestination(
            context,
            ao.channelId,
            context.actorUserId,
            client,
            admin.assertActive,
          );
        else await requirePublicLocalChannel(context, ao.channelId, client, admin.assertActive);
      } catch (error) {
        if (error instanceof ChannelInvitationRequired) invitations.push(...error.channels);
        else if (isChannelAccessFailure(error)) unavailable.push(ao.channelId);
        else throw error;
      }
    }
    if (value.downrangeChannelId) {
      try {
        if (prior?.downrangeChannelId !== value.downrangeChannelId)
          await requirePublicLocalDestination(
            context,
            value.downrangeChannelId,
            context.actorUserId,
            client,
            admin.assertActive,
          );
        else
          await requirePublicLocalChannel(
            context,
            value.downrangeChannelId,
            client,
            admin.assertActive,
          );
      } catch (error) {
        if (error instanceof ChannelInvitationRequired) invitations.push(...error.channels);
        else if (isChannelAccessFailure(error)) unavailable.push(value.downrangeChannelId);
        else throw error;
      }
    }
    if (invitations.length || unavailable.length)
      throw new ConfigurationChannelIssues(invitations, unavailable);
    if (value.automaticBackblastRepliesEnabled && value.trustedF3BotUserId) {
      const bot = await client.users.info({ user: value.trustedF3BotUserId });
      if (
        !bot.ok ||
        bot.user?.id !== value.trustedF3BotUserId ||
        bot.user.team_id !== context.teamId ||
        (bot.user.is_bot !== true && bot.user.is_app_user !== true) ||
        bot.user.deleted === true
      ) {
        throw new Error('TRUSTED_F3_BOT_INVALID');
      }
    }
    return value;
  }
  async function writeConfiguration(
    context: WorkspaceContext,
    input: unknown,
    expectedRevision: number | undefined,
    session: ClientSession,
    initialOnly = false,
  ) {
    await admin.requireAdmin(context, session);
    const value = validateSetup(input);
    if (value.f3NationRegionId) await connectionGuard?.(context, value.f3NationRegionId, session);
    if (value.f3NationRegionId) {
      if (!directory) throw new Error('F3_API_UNAVAILABLE');
      validateLinkedSetup(value, await directory.region(value.f3NationRegionId, context));
    }
    const prior = await rawConfiguration(context, session);
    if (prior?.scoringUpdate) throw new Error('SCORING_UPDATE_IN_PROGRESS');
    if ((prior?.revision ?? 0) !== (expectedRevision ?? 0))
      throw new Error('CONFIGURATION_REVISION_CONFLICT');
    if (!initialOnly && !historyCheck) throw new Error('HISTORY_CHECK_REQUIRED');
    const change = configurationChange(
      prior,
      value,
      historyCheck ? await historyCheck(context, session) : false,
    );
    const policyChanged = change.policyChanged;
    const merged = validateSetup(change.configuration);
    const timestamp = now();
    const revision = (prior?.revision ?? 0) + 1;
    const policyId = prior && !policyChanged ? prior.scoringPolicyId : randomUUID();
    const policyRevision =
      prior && !policyChanged
        ? prior.scoringPolicyRevision
        : (prior?.scoringPolicyRevision ?? 0) + 1;
    const next = configurationSchema.parse({
      ...merged,
      _id: context.teamId,
      teamId: context.teamId,
      regionId: context.regionId,
      revision,
      scoringPolicyId: policyId,
      scoringPolicyRevision: policyRevision,
      confirmedBy: context.actorUserId,
      confirmedAt: timestamp,
      fence: (prior?.fence ?? 0) + 1,
    });
    if (policyChanged)
      await policies.insertOne(
        {
          _id: policyId,
          teamId: context.teamId,
          regionId: context.regionId,
          revision: policyRevision,
          bands: value.scoringBands,
          confirmedBy: context.actorUserId,
          confirmedAt: timestamp,
        },
        { session },
      );
    const saved = await configs.replaceOne(
      {
        _id: context.teamId,
        teamId: context.teamId,
        regionId: context.regionId,
        ...(prior ? { revision: prior.revision } : {}),
      },
      configurationStorage(next),
      { upsert: !prior, session },
    );
    if (prior && saved.matchedCount !== 1) throw new Error('CONFIGURATION_REVISION_CONFLICT');
    await db.collection('configurationRevisions').insertOne(
      configurationRevisionSchema.parse({
        teamId: context.teamId,
        regionId: context.regionId,
        revision,
        actorUserId: context.actorUserId,
        committedAt: timestamp,
        before: prior ?? null,
        after: next,
      }),
      { session },
    );
    return next;
  }

  return {
    registerSetupCheck(
      check: (context: WorkspaceContext, session?: ClientSession) => Promise<boolean>,
    ) {
      if (seasonCheck) throw new Error('Season setup check already registered.');
      seasonCheck = check;
    },
    getSuggestedSetup(): SetupInput {
      return {
        regionName: '',
        timezone: 'America/Chicago',
        aos: [],
        scoringBands: [
          { minF: -40, maxF: 0, points: 5 },
          { minF: 1, maxF: 10, points: 4 },
          { minF: 11, maxF: 18, points: 3 },
          { minF: 19, maxF: 25, points: 2 },
          { minF: 26, maxF: 32, points: 1 },
          { minF: 33, maxF: 120, points: 0 },
        ],
        automaticBackblastRepliesEnabled: defaultAutomaticBackblastReplies,
      };
    },
    async beginScoringUpdate(
      context: WorkspaceContext,
      expectedRevision: number,
      update: NonNullable<ReadyConfiguration['scoringUpdate']>,
      session: ClientSession,
    ) {
      await admin.requireAdmin(context, session);
      const value = configurationSchema.shape.scoringUpdate.unwrap().parse(update);
      const result = await configs.updateOne(
        {
          _id: context.teamId,
          teamId: context.teamId,
          regionId: context.regionId,
          revision: expectedRevision,
          scoringUpdate: { $exists: false },
        },
        { $set: { scoringUpdate: value }, $inc: { fence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_UPDATE_IN_PROGRESS_OR_STALE');
    },
    async setScoringUpdateStatus(
      context: WorkspaceContext,
      operationId: string,
      status: 'staging' | 'staged' | 'publishing' | 'error',
      session: ClientSession,
    ) {
      await admin.requireAdmin(context, session);
      const result = await configs.updateOne(
        {
          _id: context.teamId,
          teamId: context.teamId,
          regionId: context.regionId,
          'scoringUpdate.operationId': operationId,
        },
        { $set: { 'scoringUpdate.status': status } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_UPDATE_OPERATION_CONFLICT');
    },
    async completeScoringCatchup(
      context: WorkspaceContext,
      operationId: string,
      expectedRevision: number,
      rawPolicy: unknown,
      session: ClientSession,
    ) {
      await admin.requireAdmin(context, session);
      const policy = proposedPolicySchema.parse(rawPolicy);
      const prior = await rawConfiguration(context, session);
      if (
        !prior ||
        prior.revision !== expectedRevision ||
        prior.scoringPolicyId !== policy._id ||
        prior.scoringPolicyRevision !== policy.revision ||
        policy.teamId !== context.teamId ||
        policy.regionId !== context.regionId ||
        JSON.stringify(validateScoringBands(policy.bands)) !==
          JSON.stringify(validateScoringBands(prior.scoringBands)) ||
        prior.scoringUpdate?.operationId !== operationId ||
        prior.scoringUpdate.desiredPolicyId !== policy._id ||
        prior.scoringUpdate.desiredPolicyRevision !== policy.revision
      )
        throw new Error('SCORING_UPDATE_OPERATION_CONFLICT');
      const { scoringUpdate: _pending, ...base } = prior;
      const timestamp = now();
      const next = configurationSchema.parse({
        ...base,
        revision: prior.revision + 1,
        fence: prior.fence + 1,
        confirmedBy: context.actorUserId,
        confirmedAt: timestamp,
      });
      const result = await configs.replaceOne(
        {
          _id: context.teamId,
          teamId: context.teamId,
          regionId: context.regionId,
          revision: expectedRevision,
          'scoringUpdate.operationId': operationId,
        },
        configurationStorage(next),
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_UPDATE_OPERATION_CONFLICT');
      await db.collection('configurationRevisions').insertOne(
        configurationRevisionSchema.parse({
          teamId: context.teamId,
          regionId: context.regionId,
          revision: next.revision,
          actorUserId: context.actorUserId,
          committedAt: timestamp,
          before: prior,
          after: next,
        }),
        { session },
      );
      return next;
    },
    async completeScoringUpdate(
      context: WorkspaceContext,
      operationId: string,
      expectedRevision: number,
      rawPolicy: unknown,
      session: ClientSession,
    ) {
      await admin.requireAdmin(context, session);
      const policy = proposedPolicySchema.parse(rawPolicy);
      const prior = await rawConfiguration(context, session);
      if (
        !prior ||
        prior.revision !== expectedRevision ||
        prior.scoringUpdate?.operationId !== operationId ||
        prior.scoringUpdate.desiredPolicyId !== policy._id ||
        prior.scoringUpdate.desiredPolicyRevision !== policy.revision ||
        policy.teamId !== context.teamId ||
        policy.regionId !== context.regionId ||
        policy.basePolicyId !== prior.scoringPolicyId ||
        policy.basePolicyRevision !== prior.scoringPolicyRevision
      )
        throw new Error('SCORING_UPDATE_OPERATION_CONFLICT');
      validateScoringBands(policy.bands);
      const { scoringUpdate: _pending, ...base } = prior;
      const timestamp = now();
      const next = configurationSchema.parse({
        ...base,
        scoringBands: policy.bands,
        scoringPolicyId: policy._id,
        scoringPolicyRevision: policy.revision,
        revision: prior.revision + 1,
        fence: prior.fence + 1,
        confirmedBy: context.actorUserId,
        confirmedAt: timestamp,
      });
      await policies.insertOne(
        {
          _id: policy._id,
          teamId: context.teamId,
          regionId: context.regionId,
          revision: policy.revision,
          bands: policy.bands,
          confirmedBy: context.actorUserId,
          confirmedAt: timestamp,
        },
        { session },
      );
      const result = await configs.replaceOne(
        {
          _id: context.teamId,
          teamId: context.teamId,
          regionId: context.regionId,
          revision: expectedRevision,
          'scoringUpdate.operationId': operationId,
        },
        configurationStorage(next),
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SCORING_UPDATE_OPERATION_CONFLICT');
      await db.collection('configurationRevisions').insertOne(
        configurationRevisionSchema.parse({
          teamId: context.teamId,
          regionId: context.regionId,
          revision: next.revision,
          actorUserId: context.actorUserId,
          committedAt: timestamp,
          before: prior,
          after: next,
        }),
        { session },
      );
      return next;
    },
    async snapshotSeasonPolicy(context: WorkspaceContext, bands: unknown, session: ClientSession) {
      await admin.requireAdmin(context, session);
      const base = await rawConfiguration(context, session);
      if (!base) throw new Error('SETUP_REQUIRED');
      const policy = await createScoringPolicyProposals(db).save(
        context,
        bands,
        base,
        session,
        now(),
      );
      return {
        scoringPolicyId: policy._id,
        scoringPolicyRevision: policy.revision,
        bands: policy.bands,
      };
    },
    async readScoringPolicy(
      context: WorkspaceContext,
      reference: { scoringPolicyId: string; scoringPolicyRevision: number },
      session?: ClientSession,
    ) {
      await admin.assertActive(context, session);
      const filter = {
        _id: reference.scoringPolicyId,
        teamId: context.teamId,
        regionId: context.regionId,
        revision: reference.scoringPolicyRevision,
      };
      const raw =
        (await policies.findOne(filter, { session })) ??
        (await db
          .collection<{ _id: string; bands: unknown }>('scoringPolicyProposals')
          .findOne(filter, { session }));
      if (!raw) throw new Error('SCORING_POLICY_HISTORY_UNAVAILABLE');
      return validateScoringBands(raw.bands);
    },
    /** Persisted scope for durable intake/commit: no F3 Nation App/Slack HTTP inside transactions. */
    async readIngestionConfiguration(
      context: WorkspaceContext,
      expectedRevision?: number,
      session?: ClientSession,
    ): Promise<ReadyConfiguration> {
      assertAutomationContext(context);
      await admin.assertActive(context, session);
      const raw = await configs.findOne(
        { _id: context.teamId, teamId: context.teamId, regionId: context.regionId },
        { session },
      );
      if (!raw) throw new Error('AUTOMATIC_CAPTURE_DISABLED');
      const stored = storedConfigurationSchema.parse(raw);
      if (expectedRevision !== undefined && stored.revision !== expectedRevision)
        throw new Error('CONFIGURATION_REVISION_CONFLICT');
      if (
        !stored.automaticBackblastRepliesEnabled ||
        !stored.trustedF3BotUserId ||
        !(await seasonCheck?.(context, session))
      )
        throw new Error('AUTOMATIC_CAPTURE_DISABLED');
      if (session) {
        const result = await configs.updateOne(
          {
            _id: context.teamId,
            teamId: context.teamId,
            regionId: context.regionId,
            revision: stored.revision,
            automaticBackblastRepliesEnabled: true,
          },
          { $inc: { fence: 1 } },
          { session },
        );
        if (result.matchedCount !== 1) throw new Error('CONFIGURATION_REVISION_CONFLICT');
      }
      const value = configurationSchema.parse({
        ...stored,
        regionName: stored.regionName ?? `F3 region #${stored.f3NationRegionId}`,
        aos: stored.aos.map((a) => ({
          ...a,
          name: a.name ?? `F3 AO #${a.f3NationAoId}`,
          schedule: a.schedule ?? {},
        })),
      });
      validateSetup(value);
      return value;
    },
    registerConnectionGuard(guard: NonNullable<typeof connectionGuard>) {
      connectionGuard = guard;
    },
    rawConfiguration,
    async configurationForRegionEditor(
      context: WorkspaceContext,
    ): Promise<ReadyConfiguration | undefined> {
      await admin.requireAdmin(context);
      const stored = await storedConfiguration(context);
      if (!stored) return undefined;
      return configurationSchema.parse({
        ...stored,
        regionName: stored.regionName ?? `Region #${stored.f3NationRegionId}`,
        aos: stored.aos.map((ao) => ({
          ...ao,
          name: ao.name ?? `F3 AO #${ao.f3NationAoId}`,
          schedule: ao.schedule ?? {},
        })),
      });
    },
    getSetupStatus: status,
    async readConfigured(context: WorkspaceContext, session: ClientSession) {
      const result = await status(context, session);
      if (!result.ready) throw new Error(`SETUP_REQUIRED:${result.missingSettings.join('|')}`);
      const config = await rawConfiguration(context, session);
      if (!config) throw new Error('SETUP_REQUIRED');
      return config;
    },
    async assertConfigured(
      context: WorkspaceContext,
      expectedRevision?: number,
      session?: ClientSession,
    ): Promise<ReadyConfiguration> {
      const result = await status(context, session);
      if (!result.ready) throw new Error(`SETUP_REQUIRED:${result.missingSettings.join('|')}`);
      if (expectedRevision !== undefined && expectedRevision !== result.configurationRevision)
        throw new Error('CONFIGURATION_REVISION_CONFLICT');
      if (session) {
        const update = await configs.updateOne(
          {
            _id: context.teamId,
            teamId: context.teamId,
            regionId: context.regionId,
            revision: result.configurationRevision,
          },
          { $inc: { fence: 1 } },
          { session },
        );
        if (update.matchedCount !== 1) throw new Error('CONFIGURATION_REVISION_CONFLICT');
      }
      const config = await rawConfiguration(context, session);
      if (!config) throw new Error('SETUP_REQUIRED');
      return config;
    },
    async confirmInitialSetup(
      context: WorkspaceContext,
      input: unknown,
      client: ChannelClient,
      expectedRevision?: number,
    ) {
      const value = await prepareConfiguration(context, input, client);
      return admin.withAdminCommit(context, async (session) => {
        const prior = await rawConfiguration(context, session);
        if (prior && (await status(context, session)).ready)
          throw new Error('INITIAL_SETUP_ALREADY_CONFIRMED');
        return writeConfiguration(context, value, expectedRevision, session, true);
      });
    },
    prepareConfiguration,
    persistConfiguration(
      context: WorkspaceContext,
      input: unknown,
      expectedRevision: number | undefined,
      session: ClientSession,
    ) {
      return writeConfiguration(context, input, expectedRevision, session);
    },
    registerHistoryCheck(
      check: (context: WorkspaceContext, session: ClientSession) => Promise<boolean>,
    ) {
      if (historyCheck) throw new Error('History check already registered.');
      historyCheck = check;
    },
  };
}
