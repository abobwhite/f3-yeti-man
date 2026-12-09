import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import { assertAutomationContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { matchesNationBackblastRoute } from '../workspace-foundation/f3-nation/backblast-route.ts';
import { createEntryRepository, type Entry, entrySchema } from './entry-repository.ts';
import { assertSaveRetryAllowed } from './entry-rules.ts';
import { nationFacts, nationInputSchema, sameNationFacts } from './nation-entry-rules.ts';
import { pointsForTemperature, sumPoints } from './scoring.ts';
import { seasonPolicyConfiguration } from './season-policy.ts';
import { migrateSeasonPolicy, type PolicyReader } from './season-policy-migration.ts';
import { createSeasonRepository } from './season-repository.ts';

type Binding = {
  _id: string;
  teamId: string;
  regionId: string;
  eventInstanceId: number;
  generation: number;
  entryId?: string;
};
export type NationReadToken = {
  teamId: string;
  regionId: string;
  eventInstanceId: number;
  generation: number;
  entryId?: string;
  version: number;
  identities: NonNullable<Entry['nationReference']>['identities'];
};
type Foundation = {
  fenceActive(context: WorkspaceContext, session: ClientSession): Promise<void>;
  readIngestionConfiguration(
    context: WorkspaceContext,
    revision?: number,
    session?: ClientSession,
  ): Promise<ReadyConfiguration>;
  readScoringPolicy?: PolicyReader;
};
export function createNationEntryProvider({
  db,
  client,
  foundation,
  now = () => new Date(),
}: {
  db: Db;
  client: MongoClient;
  foundation: Foundation;
  now?: () => Date;
}) {
  const bindings = db.collection<Binding>('nationEntryBindings');
  const entries = createEntryRepository(db),
    seasons = createSeasonRepository(db);
  const scope = (c: WorkspaceContext) => {
    assertAutomationContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  const key = (c: WorkspaceContext, id: number) =>
    `${c.teamId}:${c.regionId}:${z.number().int().positive().safe().parse(id)}`;
  return {
    /** Advance before remote reads, including no-op reads, so late results cannot overwrite newer reads. */
    async begin(context: WorkspaceContext, eventInstanceId: number): Promise<NationReadToken> {
      const tenant = scope(context);
      await foundation.readIngestionConfiguration(context);
      const binding = await bindings.findOneAndUpdate(
        { _id: key(context, eventInstanceId), ...tenant },
        { $setOnInsert: { ...tenant, eventInstanceId }, $inc: { generation: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
      if (!binding) throw new Error('NATION_BINDING_UNAVAILABLE');
      const entry = binding.entryId ? await entries.get(context, binding.entryId) : null;
      return {
        ...tenant,
        eventInstanceId,
        generation: binding.generation,
        entryId: entry?.entryId,
        version: entry?.version ?? 0,
        identities: entry?.nationReference?.identities ?? [],
      };
    },
    async accept(
      context: WorkspaceContext,
      raw: unknown,
      read: NationReadToken,
      revision: number,
      fenceSource: (session: ClientSession) => Promise<void>,
    ) {
      const tenant = scope(context),
        input = nationInputSchema.parse(raw);
      if (
        read.teamId !== context.teamId ||
        read.regionId !== context.regionId ||
        input.eventInstanceId !== read.eventInstanceId
      )
        throw new Error('STALE_NATION_READ');
      const session = client.startSession();
      const deadline = Date.now() + 10000;
      let attempts = 0;
      try {
        return await session.withTransaction(
          async () => {
            assertSaveRetryAllowed(++attempts, deadline, Date.now());
            await foundation.fenceActive(context, session);
            const config = await foundation.readIngestionConfiguration(context, revision, session);
            if (config.scoringUpdate) throw new Error('SCORING_UPDATE_IN_PROGRESS');
            if (input.trustedBotUserId !== config.trustedF3BotUserId)
              throw new Error('SOURCE_CONFIGURATION_CHANGED');
            const ao = config.aos.find(
              (a) =>
                a.active &&
                a.f3NationAoId === input.aoId &&
                input.regionId === config.f3NationRegionId,
            );
            if (
              input.source.channelId !== config.downrangeChannelId &&
              (!ao ||
                (ao.channelId !== input.source.channelId &&
                  !(
                    matchesNationBackblastRoute(
                      config,
                      input.source.channelId,
                      input.backblastRoute,
                    ) && input.backblastRoute?.aoId === input.aoId
                  )))
            )
              throw new Error('SOURCE_CONFIGURATION_CHANGED');
            const lockedRead = await bindings.updateOne(
              { _id: key(context, input.eventInstanceId), ...tenant, generation: read.generation },
              { $inc: { commitFence: 1 } },
              { session },
            );
            if (lockedRead.matchedCount !== 1) throw new Error('STALE_NATION_READ');
            await fenceSource(session);
            const before = read.entryId ? await entries.get(context, read.entryId, session) : null;
            if ((before?.version ?? 0) !== read.version) throw new Error('VERSION_CONFLICT');
            if (before?.status === 'archived')
              return { status: 'archived' as const, entryId: before.entryId };
            const canonicalInput = { ...input };
            if (before?.nationReference) {
              canonicalInput.source = before.nationReference.source;
              delete canonicalInput.backblastRoute;
              if (before.nationReference.backblastRoute)
                canonicalInput.backblastRoute = before.nationReference.backblastRoute;
            }
            const facts = nationFacts(
              canonicalInput,
              ao?.aoId ?? `nation:${input.regionId}:${input.aoId}`,
              config.timezone,
              now(),
            );
            let season = await seasons.byDate(
              context.teamId,
              context.regionId,
              facts.workoutReference.localDate,
              session,
            );
            if (!season) throw new Error('WORKOUT_OUTSIDE_CONFIGURED_SEASONS');
            if (season.timezone !== config.timezone) throw new Error('WORKOUT_TIMEZONE_CONFLICT');
            const migrated = await migrateSeasonPolicy(
              db,
              context,
              season,
              config,
              session,
              foundation.readScoringPolicy,
            );
            season = migrated;
            await seasons.fenceOpen(context.teamId, context.regionId, season.seasonId, session);
            const policy = seasonPolicyConfiguration(config, migrated.scoring);
            if (
              before &&
              (!before.nationReference ||
                before.nationReference.eventInstanceId !== input.eventInstanceId)
            )
              return { status: 'manual-review' as const, entryId: before.entryId };
            if (
              before &&
              (before.seasonId !== season.seasonId ||
                before.workoutReference.startAtUtc.getTime() !==
                  facts.workoutReference.startAtUtc.getTime() ||
                before.workoutReference.aoId !== facts.workoutReference.aoId)
            )
              return { status: 'reference-review' as const, entryId: before.entryId };
            const source = {
              ...input.source,
              role: 'backblast' as const,
              qUserIds: facts.sourceQUserIds,
            };
            const sourceEntry = await entries.bySource(context, source, session);
            const collision =
              sourceEntry ?? (await entries.byReference(context, facts.workoutReference, session));
            if (collision && collision.entryId !== before?.entryId) {
              // Retain manual/archive identity; accepting a Nation snapshot requires explicit adoption.
              return {
                status:
                  collision.status === 'archived'
                    ? ('archived' as const)
                    : ('manual-review' as const),
                entryId: collision.entryId,
              };
            }
            if (!before && !facts.paxUserIds.length)
              return { status: 'no-local-attendees' as const };
            if (before) {
              const same = sameNationFacts(before, facts);
              if (same) {
                if (!sourceEntry)
                  await entries.linkSource(context, source, before.entryId, session);
                return { status: 'unchanged' as const, entryId: before.entryId };
              }
            }
            const timestamp = now(),
              entryId = before?.entryId ?? randomUUID();
            const pointsPerPax = pointsForTemperature(facts.temperatureF, policy.scoringBands);
            sumPoints(facts.paxUserIds.map(() => pointsPerPax));
            const after = entrySchema.parse({
              _id: entryId,
              schemaVersion: 1,
              ...tenant,
              entryId,
              seasonId: season.seasonId,
              ...facts,
              pointsPerPax,
              scoringPolicyId: policy.scoringPolicyId,
              scoringPolicyRevision: policy.scoringPolicyRevision,
              generationId:
                season.publishedScoring?.generationId ?? `policy:${policy.scoringPolicyId}`,
              status: 'active',
              version: (before?.version ?? 0) + 1,
              createdBy: before?.createdBy ?? context.actorUserId,
              createdAt: before?.createdAt ?? timestamp,
              updatedBy: context.actorUserId,
              updatedAt: timestamp,
            });
            if (
              season.publishedScoring &&
              (season.publishedScoring.scoringPolicyId !== policy.scoringPolicyId ||
                season.publishedScoring.scoringPolicyRevision !== policy.scoringPolicyRevision)
            )
              throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
            const operationKey = `nation:${input.eventInstanceId}:${read.generation}`;
            const receipt = {
              ...tenant,
              operationKey,
              actorUserId: context.actorUserId,
              payloadHash: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
              entryId,
              version: after.version,
              outcome: 'saved' as const,
              committedAt: timestamp,
            };
            await entries.save(context, before, after, session);
            await entries.recordEffects(
              context,
              before,
              after,
              receipt,
              'Automatic F3 Nation weather/actual-attendance synchronization',
              input.source.channelId,
              sourceEntry ? undefined : source,
              session,
            );
            await entries.recordReceipt(context, receipt, session);
            await bindings.updateOne(
              { _id: key(context, input.eventInstanceId), ...tenant, generation: read.generation },
              { $set: { entryId } },
              { session },
            );
            return { status: 'saved' as const, entryId };
          },
          { maxCommitTimeMS: 5000 },
        );
      } finally {
        await session.endSession();
      }
    },
  };
}
