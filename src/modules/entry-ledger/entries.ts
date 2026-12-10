import { type ClientSession, type Db, type MongoClient, MongoServerError } from 'mongodb';
import { z } from 'zod';
import {
  type ChannelClient,
  requirePublicLocalDestination,
} from '../workspace-foundation/channels.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { requireMember, validateNewAttendees } from '../workspace-foundation/members.ts';
import { createEntryRepository, type SaveReceipt, sourceSchema } from './entry-repository.ts';
import {
  assertEditableEntry,
  assertReceiptMatches,
  assertSaveRetryAllowed,
  assertSeasonEligibility,
  buildSavedEntry,
  configuredAo,
  duplicateEntry,
  parseSaveCommand,
} from './entry-rules.ts';
import { createGenerationRefreshes } from './generation-refreshes.ts';
import { createPublishedReads } from './published-reads.ts';
import { fenceOpenSeasons } from './season-fence.ts';
import { seasonPolicyConfiguration } from './season-policy.ts';
import { migrateSeasonPolicy, type PolicyReader } from './season-policy-migration.ts';
import { createSeasonRepository } from './season-repository.ts';
import { workoutReferenceInputSchema } from './types.ts';
import { validateWorkoutReference } from './workout-reference.ts';

export type { Entry, SaveReceipt } from './entry-repository.ts';

type Dependencies = {
  client: MongoClient;
  db: Db;
  foundation: {
    readScoringPolicy?: PolicyReader;
    withAdminCommit?<T>(
      context: WorkspaceContext,
      action: (session: ClientSession) => Promise<T>,
    ): Promise<T>;
    assertActive(context: WorkspaceContext, session?: ClientSession): Promise<unknown>;
    fenceActive(context: WorkspaceContext, session: ClientSession): Promise<void>;
    readConfigured?(context: WorkspaceContext, session: ClientSession): Promise<ReadyConfiguration>;
    assertConfigured(
      context: WorkspaceContext,
      revision?: number,
      session?: ClientSession,
    ): Promise<ReadyConfiguration>;
  };
  slack: ChannelClient | ((context: WorkspaceContext) => Promise<ChannelClient>);
  now?: () => Date;
};

export function createEntryProvider({
  db,
  client,
  foundation,
  slack,
  now = () => new Date(),
}: Dependencies) {
  const repository = createEntryRepository(db);
  const seasons = createSeasonRepository(db);
  async function authorize(context: WorkspaceContext) {
    assertWorkspaceContext(context);
    const client = typeof slack === 'function' ? await slack(context) : slack;
    await requireMember(context, context.actorUserId, client, foundation.assertActive);
    return client;
  }
  const refreshes = createGenerationRefreshes(db, client, foundation.fenceActive);
  const reads = createPublishedReads(
    db,
    client,
    async (context, session) => {
      await foundation.assertActive(context, session);
      if (session && foundation.readConfigured) await foundation.readConfigured(context, session);
      else await foundation.assertConfigured(context, undefined, session);
    },
    now,
  );
  async function snapshot<T>(action: (session: ClientSession) => Promise<T>) {
    const session = client.startSession();
    try {
      return await session.withTransaction(() => action(session), {
        readConcern: { level: 'snapshot' },
        maxCommitTimeMS: 5000,
      });
    } finally {
      await session.endSession();
    }
  }
  return {
    async scoringConfiguration(
      context: WorkspaceContext,
      localDate: string,
      config: ReadyConfiguration,
    ): Promise<ReadyConfiguration> {
      await authorize(context);
      return snapshot(async (session) => {
        const selected = await seasons.byDate(context.teamId, context.regionId, localDate, session);
        if (!selected) return { ...config, seasonScoringResolved: true };
        const migrated = await migrateSeasonPolicy(
          db,
          context,
          selected,
          config,
          session,
          foundation.readScoringPolicy,
          !!config.scoringUpdate,
        );
        const effective = seasonPolicyConfiguration(config, migrated.scoring);
        return {
          ...effective,
          seasonScoringResolved: true,
          entryScoring: {
            seasonId: migrated.seasonId,
            scoringPolicyId: effective.scoringPolicyId,
            scoringPolicyRevision: effective.scoringPolicyRevision,
          },
          ...(migrated.pendingScoringOperationId
            ? {
                scoringUpdate: {
                  operationId: migrated.pendingScoringOperationId,
                  desiredPolicyId: migrated.scoring.desired.scoringPolicyId,
                  desiredPolicyRevision: migrated.scoring.desired.scoringPolicyRevision,
                  status: 'staging' as const,
                },
              }
            : {}),
        };
      });
    },
    nextPublicationRefresh: refreshes.next,
    queuePublicationRefresh: refreshes.queue,
    async readPublishedPage(
      context: WorkspaceContext,
      input: { seasonId?: string; cursor?: string; limit?: number },
    ) {
      await authorize(context);
      return reads.page(context, input);
    },
    async assertCurrentRead(context: WorkspaceContext, readId: string, forShare = true) {
      await authorize(context);
      return reads.assertCurrent(context, readId, forShare);
    },
    async getSaveReceipt(context: WorkspaceContext, operationKey: string) {
      await authorize(context);
      z.string().min(1).max(200).parse(operationKey);
      const receipt = await repository.receipt(context, operationKey);
      if (receipt && receipt.actorUserId !== context.actorUserId)
        throw new Error('NOT_FOUND_OR_FORBIDDEN');
      return receipt;
    },
    async getSummaryState(context: WorkspaceContext, entryId: string) {
      assertWorkspaceContext(context);
      return snapshot(async (session) => {
        const config = await (foundation.readConfigured
          ? foundation.readConfigured(context, session)
          : foundation.assertConfigured(context, undefined, session));
        const entry = await repository.get(context, z.uuid().parse(entryId), session);
        if (!entry) throw new Error('NOT_FOUND_OR_FORBIDDEN');
        const season = await seasons.get(context.teamId, context.regionId, entry.seasonId, session);
        const ao = config.aos.find((item) => item.aoId === entry.workoutReference.aoId);
        const destination = entry.nationReference
          ? {
              name: entry.nationReference.aoName,
              channelId:
                entry.nationReference.destinationChannelId ??
                entry.nationReference.source.channelId,
            }
          : ao;
        if (!season || !destination) throw new Error('SUMMARY_CONFIGURATION_UNAVAILABLE');
        return {
          entry,
          aoName: destination.name,
          channelId: destination.channelId,
          locked: season.locked,
          warnings: season.pendingScoringOperationId
            ? [
                `Scoring update ${season.pendingScoringOperationId} in progress — showing the last published scores.`,
              ]
            : [],
        };
      });
    },
    async getEntry(context: WorkspaceContext, entryId: string) {
      await authorize(context);
      const entry = await snapshot((session) =>
        repository.get(context, z.uuid().parse(entryId), session),
      );
      if (!entry) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      return entry;
    },
    async findByWorkoutReference(
      context: WorkspaceContext,
      reference: { aoId: string; localDate: string; localStartTime: string },
    ) {
      await authorize(context);
      return snapshot((session) =>
        repository.byReference(
          context,
          workoutReferenceInputSchema
            .pick({ aoId: true, localDate: true, localStartTime: true })
            .parse(reference),
          session,
        ),
      );
    },
    async findBySource(context: WorkspaceContext, source: unknown) {
      await authorize(context);
      return snapshot((session) =>
        repository.bySource(context, sourceSchema.parse(source), session),
      );
    },
    async saveEntry(
      context: WorkspaceContext,
      raw: unknown,
      expectedVersion: number,
      expectedConfigurationRevision: number,
      operationKey: string,
    ): Promise<SaveReceipt> {
      const memberClient = await authorize(context);
      const { input, temperatureF, payloadHash } = parseSaveCommand(
        raw,
        expectedVersion,
        expectedConfigurationRevision,
        operationKey,
      );
      const committed = await repository.receipt(context, operationKey);
      if (committed) {
        assertReceiptMatches(committed, context.actorUserId, payloadHash);
        return committed;
      }
      const priorEntryId = input.entryId;
      const priorEntry = priorEntryId
        ? await snapshot((session) => repository.get(context, priorEntryId, session))
        : null;
      await validateNewAttendees(
        context,
        input.reference.paxUserIds,
        priorEntry?.paxUserIds ?? [],
        memberClient,
        foundation.assertActive,
      );
      const reviewed = await foundation.assertConfigured(context, expectedConfigurationRevision);
      const ao = configuredAo(reviewed, input.reference.aoId, priorEntry?.workoutReference.aoId);
      await requirePublicLocalDestination(
        context,
        ao.channelId,
        context.actorUserId,
        memberClient,
        foundation.assertActive,
      );
      const session = client.startSession();
      const deadline = Date.now() + 10_000;
      let attempts = 0;
      try {
        const commit = async (session: ClientSession) => {
          assertSaveRetryAllowed(++attempts, deadline, Date.now());
          // No remote calls inside this retryable transaction.
          await foundation.fenceActive(context, session);
          const priorReceipt = await repository.receipt(context, operationKey, session);
          if (priorReceipt) {
            assertReceiptMatches(priorReceipt, context.actorUserId, payloadHash);
            return priorReceipt;
          }
          const config = await foundation.assertConfigured(
            context,
            expectedConfigurationRevision,
            session,
          );
          const before = input.entryId
            ? await repository.get(context, input.entryId, session)
            : null;
          assertEditableEntry(before, input, expectedVersion);
          const facts = validateWorkoutReference(
            input.reference,
            new Set(
              config.aos
                .filter((item) => item.active || before?.workoutReference.aoId === item.aoId)
                .map((item) => item.aoId),
            ),
            new Set(input.reference.paxUserIds),
            now(),
          );
          let season = await seasons.byDate(
            context.teamId,
            context.regionId,
            facts.workoutReference.localDate,
            session,
          );
          assertSeasonEligibility(season, config.timezone, facts.workoutReference.timezone);
          if (!season) throw new Error('WORKOUT_OUTSIDE_CONFIGURED_SEASONS');
          const migratedSeason = await migrateSeasonPolicy(
            db,
            context,
            season,
            config,
            session,
            foundation.readScoringPolicy,
          );
          season = migratedSeason;
          const seasonConfig = seasonPolicyConfiguration(config, migratedSeason.scoring);
          await fenceOpenSeasons(
            seasons,
            context,
            [season.seasonId, ...(before ? [before.seasonId] : [])],
            session,
            async () => {},
          );
          if (
            input.reviewedScoring &&
            (input.reviewedScoring.seasonId !== season.seasonId ||
              input.reviewedScoring.scoringPolicyId !== seasonConfig.scoringPolicyId ||
              input.reviewedScoring.scoringPolicyRevision !== seasonConfig.scoringPolicyRevision)
          )
            throw new Error('REVIEW_SCORING_POLICY_REQUIRED');
          const collision =
            (input.source ? await repository.bySource(context, input.source, session) : null) ??
            (await repository.byReference(context, facts.workoutReference, session));
          const timestamp = now();
          const duplicate = duplicateEntry(before, collision);
          if (duplicate) {
            const receipt: SaveReceipt = {
              teamId: context.teamId,
              regionId: context.regionId,
              operationKey,
              actorUserId: context.actorUserId,
              payloadHash,
              entryId: duplicate.entryId,
              version: duplicate.version,
              outcome: 'duplicate',
              committedAt: timestamp,
            };
            await repository.recordReceipt(context, receipt, session);
            return receipt;
          }
          const after = buildSavedEntry(
            context,
            before,
            facts,
            input,
            temperatureF,
            seasonConfig,
            season.seasonId,
            timestamp,
          );
          if (season.publishedScoring) {
            if (
              season.publishedScoring.scoringPolicyId !== seasonConfig.scoringPolicyId ||
              season.publishedScoring.scoringPolicyRevision !== seasonConfig.scoringPolicyRevision
            )
              throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
            after.generationId = season.publishedScoring.generationId;
          }
          const entryId = after.entryId;
          const receipt: SaveReceipt = {
            teamId: context.teamId,
            regionId: context.regionId,
            operationKey,
            actorUserId: context.actorUserId,
            payloadHash,
            entryId,
            version: after.version,
            outcome: 'saved',
            committedAt: timestamp,
          };
          await repository.save(context, before, after, session);
          await repository.recordEffects(
            context,
            before,
            after,
            receipt,
            input.reason,
            ao.channelId,
            input.source,
            session,
          );
          await repository.recordReceipt(context, receipt, session);
          return receipt;
        };
        if (input.adminBrowser) {
          if (!foundation.withAdminCommit) throw new Error('NOT_FOUND_OR_FORBIDDEN');
          return await foundation.withAdminCommit(context, commit);
        }
        return await session.withTransaction(() => commit(session), { maxCommitTimeMS: 5000 });
      } catch (error) {
        if (error instanceof MongoServerError) throw new Error('ENTRY_SAVE_CONFLICT_RETRY');
        throw error;
      } finally {
        await session.endSession();
      }
    },
  };
}
