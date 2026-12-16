import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import {
  assertAutomationContext,
  assertWorkspaceContext,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { matchesNationBackblastRoute } from '../workspace-foundation/f3-nation/backblast-route.ts';
import { createEntryRepository, type Entry, entrySchema } from './entry-repository.ts';
import { assertSaveRetryAllowed } from './entry-rules.ts';
import { nationFacts, nationInputSchema, sameNationFacts } from './nation-entry-rules.ts';
import { pointsForTemperature, sumPoints } from './scoring.ts';
import { fenceOpenSeasons } from './season-fence.ts';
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
  manual?: boolean;
  nextRefreshAt?: Date;
  refreshLeaseId?: string;
  refreshLeaseUntil?: Date;
};
export type ManualNationRefresh = {
  _id: string;
  teamId: string;
  regionId: string;
  eventInstanceId: number;
  entryId: string;
  refreshLeaseId: string;
};
export type NationReadToken = {
  actorUserId?: string;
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
  readManualConfiguration?(
    context: WorkspaceContext,
    revision?: number,
    session?: ClientSession,
  ): Promise<ReadyConfiguration>;
  authorizeManual?(context: WorkspaceContext): Promise<void>;
  readScoringPolicy?: PolicyReader;
};
export function createNationEntryProvider({
  db,
  client,
  foundation,
  now = () => new Date(),
  manual = false,
}: {
  db: Db;
  client: MongoClient;
  foundation: Foundation;
  now?: () => Date;
  manual?: boolean;
}) {
  const bindings = db.collection<Binding>('nationEntryBindings');
  const entries = createEntryRepository(db),
    seasons = createSeasonRepository(db);
  const scope = (c: WorkspaceContext) => {
    if (manual) assertWorkspaceContext(c);
    else assertAutomationContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  const key = (c: WorkspaceContext, id: number) =>
    `${c.teamId}:${c.regionId}:${z.number().int().positive().safe().parse(id)}`;
  const configuration = (context: WorkspaceContext, revision?: number, session?: ClientSession) => {
    if (!manual) return foundation.readIngestionConfiguration(context, revision, session);
    if (!foundation.readManualConfiguration) throw new Error('MANUAL_NATION_UNAVAILABLE');
    return foundation.readManualConfiguration(context, revision, session);
  };
  async function authorize(context: WorkspaceContext) {
    scope(context);
    if (manual) {
      if (!foundation.authorizeManual) throw new Error('MANUAL_NATION_UNAVAILABLE');
      await foundation.authorizeManual(context);
    }
  }
  return {
    /** Advance before remote reads, including no-op reads, so late results cannot overwrite newer reads. */
    async nextManualRefresh(): Promise<ManualNationRefresh | null> {
      const row = await bindings.findOneAndUpdate(
        {
          manual: true,
          entryId: { $type: 'string' },
          nextRefreshAt: { $lte: now() },
          $or: [{ refreshLeaseUntil: { $exists: false } }, { refreshLeaseUntil: { $lte: now() } }],
        },
        {
          $set: {
            refreshLeaseId: randomUUID(),
            refreshLeaseUntil: new Date(now().getTime() + 120000),
          },
        },
        { returnDocument: 'after', sort: { nextRefreshAt: 1 } },
      );
      return row?.entryId && row.refreshLeaseId
        ? {
            _id: row._id,
            teamId: row.teamId,
            regionId: row.regionId,
            eventInstanceId: row.eventInstanceId,
            entryId: row.entryId,
            refreshLeaseId: row.refreshLeaseId,
          }
        : null;
    },
    async finishManualRefresh(
      context: WorkspaceContext,
      lease: ManualNationRefresh,
      delay: number,
    ) {
      assertAutomationContext(context);
      await bindings.updateOne(
        {
          _id: lease._id,
          teamId: context.teamId,
          regionId: context.regionId,
          refreshLeaseId: lease.refreshLeaseId,
        },
        {
          $set: { nextRefreshAt: new Date(now().getTime() + delay) },
          $unset: { refreshLeaseId: '', refreshLeaseUntil: '' },
        },
      );
    },
    async fenceManualRefresh(
      context: WorkspaceContext,
      lease: ManualNationRefresh,
      session: ClientSession,
    ) {
      assertAutomationContext(context);
      const result = await bindings.updateOne(
        {
          _id: lease._id,
          teamId: context.teamId,
          regionId: context.regionId,
          refreshLeaseId: lease.refreshLeaseId,
          refreshLeaseUntil: { $gt: now() },
        },
        { $inc: { commitFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('SOURCE_CHANGED');
    },
    async begin(
      context: WorkspaceContext,
      eventInstanceId: number,
      adoption?: { entryId: string; version: number },
    ): Promise<NationReadToken> {
      const tenant = scope(context);
      await authorize(context);
      if (adoption && !manual) throw new Error('SYSTEM_CONTEXT_REQUIRED');
      await configuration(context);
      const binding = await bindings.findOneAndUpdate(
        { _id: key(context, eventInstanceId), ...tenant },
        { $setOnInsert: { ...tenant, eventInstanceId }, $inc: { generation: 1 } },
        { upsert: true, returnDocument: 'after' },
      );
      if (!binding) throw new Error('NATION_BINDING_UNAVAILABLE');
      if (adoption && binding.entryId && binding.entryId !== adoption.entryId)
        throw new Error('NATION_INSTANCE_ALREADY_LINKED');
      const target = adoption?.entryId ?? binding.entryId;
      const entry = target ? await entries.get(context, target) : null;
      if (
        adoption &&
        entry?.nationReference &&
        entry.nationReference.eventInstanceId !== eventInstanceId
      )
        throw new Error('NATION_ALREADY_LINKED');
      if (adoption && (!entry || entry.version !== adoption.version))
        throw new Error('VERSION_CONFLICT');
      return {
        ...tenant,
        ...(manual ? { actorUserId: context.actorUserId } : {}),
        eventInstanceId,
        generation: binding.generation,
        entryId: entry?.entryId,
        version: entry?.version ?? 0,
        identities: entry?.nationReference?.identities ?? [],
      };
    },
    async preflight(
      context: WorkspaceContext,
      raw: unknown,
      read: NationReadToken,
      revision: number,
      fence: (session: ClientSession) => Promise<void>,
    ) {
      if (!manual) throw new Error('MANUAL_CONTEXT_REQUIRED');
      await authorize(context);
      const input = nationInputSchema.parse(raw),
        tenant = scope(context);
      if (
        (manual && read.actorUserId !== context.actorUserId) ||
        read.teamId !== context.teamId ||
        read.regionId !== context.regionId ||
        read.eventInstanceId !== input.eventInstanceId
      )
        throw new Error('STALE_NATION_READ');
      const session = client.startSession();
      try {
        return await session.withTransaction(async () => {
          await foundation.fenceActive(context, session);
          const config = await configuration(context, revision, session);
          if (config.scoringUpdate) throw new Error('SCORING_UPDATE_IN_PROGRESS');
          const binding = await bindings.findOne(
            { _id: key(context, input.eventInstanceId), ...tenant },
            { session },
          );
          if (binding?.generation !== read.generation) throw new Error('STALE_NATION_READ');
          const before = read.entryId ? await entries.get(context, read.entryId, session) : null;
          if ((before?.version ?? 0) !== read.version) throw new Error('VERSION_CONFLICT');
          if (before?.status === 'archived') throw new Error('ENTRY_ARCHIVED');
          const ao = config.aos.find(
            (a) =>
              a.active &&
              a.f3NationAoId === input.aoId &&
              input.regionId === config.f3NationRegionId,
          );
          const facts = nationFacts(
            input,
            ao?.aoId ?? `nation:${input.regionId}:${input.aoId}`,
            config.timezone,
            now(),
          );
          const season = await seasons.byDate(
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
          await fenceOpenSeasons(
            seasons,
            context,
            [season.seasonId, ...(before ? [before.seasonId] : [])],
            session,
            async () => {},
          );
          await fence(session);
          const policy = seasonPolicyConfiguration(config, migrated.scoring);
          return {
            temperatureF: facts.temperatureSnapshot.temperatureF,
            scoringTemperatureF: facts.temperatureF,
            paxUserIds: facts.paxUserIds,
            pointsPerPax: pointsForTemperature(facts.temperatureF, policy.scoringBands),
            before,
            facts,
          };
        });
      } finally {
        await session.endSession();
      }
    },
    async accept(
      context: WorkspaceContext,
      raw: unknown,
      read: NationReadToken,
      revision: number,
      fenceSource: (session: ClientSession) => Promise<void>,
      accepted?: (entryId: string, session: ClientSession) => Promise<void>,
    ) {
      const tenant = scope(context),
        input = nationInputSchema.parse(raw);
      await authorize(context);
      if (accepted && !manual) throw new Error('MANUAL_CONTEXT_REQUIRED');
      if (
        (manual && read.actorUserId !== context.actorUserId) ||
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
            const config = await configuration(context, revision, session);
            const before = read.entryId ? await entries.get(context, read.entryId, session) : null;
            const manualLink =
              input.linkOrigin === 'manual' &&
              (manual || before?.nationReference?.linkOrigin === 'manual');
            if (config.scoringUpdate) throw new Error('SCORING_UPDATE_IN_PROGRESS');
            if (!manualLink && input.trustedBotUserId !== config.trustedF3BotUserId)
              throw new Error('SOURCE_CONFIGURATION_CHANGED');
            const ao = config.aos.find(
              (a) =>
                a.active &&
                a.f3NationAoId === input.aoId &&
                input.regionId === config.f3NationRegionId,
            );
            if (
              !(
                manualLink &&
                (config.aos.some((a) => a.active && a.channelId === input.source.channelId) ||
                  (!!input.destinationChannelId &&
                    (input.destinationChannelId === config.downrangeChannelId ||
                      config.aos.some(
                        (a) => a.active && a.channelId === input.destinationChannelId,
                      ))))
              ) &&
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
            if (
              input.destinationChannelId &&
              (!manualLink ||
                !(
                  config.downrangeChannelId === input.destinationChannelId ||
                  config.aos.some((a) => a.active && a.channelId === input.destinationChannelId)
                ))
            )
              throw new Error('SOURCE_CONFIGURATION_CHANGED');
            const lockedRead = await bindings.updateOne(
              { _id: key(context, input.eventInstanceId), ...tenant, generation: read.generation },
              { $inc: { commitFence: 1 } },
              { session },
            );
            if (lockedRead.matchedCount !== 1) throw new Error('STALE_NATION_READ');
            await fenceSource(session);
            if ((before?.version ?? 0) !== read.version) throw new Error('VERSION_CONFLICT');
            if (before?.status === 'archived')
              return { status: 'archived' as const, entryId: before.entryId };
            const canonicalInput = { ...input };
            if (before?.nationReference) {
              canonicalInput.source = before.nationReference.source;
              if (before.nationReference.linkOrigin === 'manual')
                canonicalInput.linkOrigin = 'manual';
              if (!manual && before.nationReference.destinationChannelId)
                canonicalInput.destinationChannelId = before.nationReference.destinationChannelId;
              delete canonicalInput.backblastRoute;
              if (before.nationReference.backblastRoute)
                canonicalInput.backblastRoute = before.nationReference.backblastRoute;
            }
            if (
              canonicalInput.destinationChannelId &&
              !(
                config.downrangeChannelId === canonicalInput.destinationChannelId ||
                config.aos.some(
                  (a) => a.active && a.channelId === canonicalInput.destinationChannelId,
                )
              )
            )
              throw new Error('SOURCE_CONFIGURATION_CHANGED');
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
            await fenceOpenSeasons(
              seasons,
              context,
              [season.seasonId, ...(manual && before ? [before.seasonId] : [])],
              session,
              async () => {},
            );
            const policy = seasonPolicyConfiguration(config, migrated.scoring);
            if (
              before &&
              !manual &&
              (!before.nationReference ||
                before.nationReference.eventInstanceId !== input.eventInstanceId)
            )
              return { status: 'manual-review' as const, entryId: before.entryId };
            if (
              before &&
              !manual &&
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
              // Retain manual/archive identity; accepting a F3 Nation App snapshot requires explicit adoption.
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
                await accepted?.(before.entryId, session);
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
              manual
                ? 'Explicit F3 Nation App fact adoption'
                : 'Automatic F3 Nation App weather/actual-attendance synchronization',
              facts.nationReference.destinationChannelId ?? input.source.channelId,
              sourceEntry ? undefined : source,
              session,
            );
            await entries.recordReceipt(context, receipt, session);
            await bindings.updateOne(
              { _id: key(context, input.eventInstanceId), ...tenant, generation: read.generation },
              {
                $set: {
                  entryId,
                  ...(facts.nationReference.linkOrigin === 'manual'
                    ? { manual: true, nextRefreshAt: new Date(now().getTime() + 300000) }
                    : {}),
                },
              },
              { session },
            );
            await accepted?.(entryId, session);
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
