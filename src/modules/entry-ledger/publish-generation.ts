import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { entrySchema } from './entry-repository.ts';
import { refreshSchema } from './generation-refreshes.ts';
import { assertGenerationMatchesFacts } from './publication-rules.ts';
import {
  assertPublicationReady,
  publishedEntries,
  publishedScoringSchema,
} from './published-scores.ts';
import { stagedRevisionSchema, stagedScoreSchema } from './recalculation-batches.ts';
import { createScoreGenerationRepository, recalculationSchema } from './score-generations.ts';
import { createSeasonRepository } from './season-repository.ts';

const publicationSchema = z.object({
  teamId: z.string(),
  regionId: z.uuid(),
  operationId: z.uuid(),
  seasonId: z.uuid(),
  before: publishedScoringSchema.nullable(),
  after: publishedScoringSchema,
  actorUserId: z.string().min(1),
  reason: z.string().min(1),
  committedAt: z.date(),
});
/** Only a generation pointer is published. Immutable source facts and historical scores stay intact. */
export function createGenerationPublication(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'requireAdmin' | 'withAdminCommit'
  >;
  configuration: Pick<
    ReturnType<typeof createConfigurationProvider>,
    | 'rawConfiguration'
    | 'setScoringUpdateStatus'
    | 'completeScoringUpdate'
    | 'completeScoringCatchup'
  >;
  now?: () => Date;
}) {
  const { db, contexts, configuration } = options;
  const now = options.now ?? (() => new Date());
  const operations = createScoreGenerationRepository(db),
    seasons = createSeasonRepository(db);
  async function transaction<T>(
    c: WorkspaceContext,
    action: (session: ClientSession) => Promise<T>,
  ) {
    return contexts.withAdminCommit(
      c,
      async (session) => {
        await contexts.requireAdmin(c, session);
        return action(session);
      },
      { maxAttempts: 3, deadline: Date.now() + 10000 },
    );
  }
  return {
    async publishNext(c: WorkspaceContext, operationId: string) {
      z.uuid().parse(operationId);
      try {
        return await transaction(c, async (session) => {
          const op = await operations.get(c, operationId, session);
          if (op.status === 'completed') return op;
          if (op.status === 'error') throw new Error('RECALCULATION_RESUME_REQUIRED');
          if (op.status !== 'staged' && op.status !== 'publishing')
            throw new Error('INCOMPLETE_GENERATION');
          const tenant = { teamId: c.teamId, regionId: c.regionId };
          const config = await configuration.rawConfiguration(c, session);
          if (
            !op.seasonId &&
            (!config ||
              config.revision !== op.configurationRevision ||
              config.scoringPolicyId !== op.publishedPolicyId ||
              config.scoringPolicyRevision !== op.publishedPolicyRevision ||
              config.scoringUpdate?.operationId !== operationId ||
              config.scoringUpdate.desiredPolicyId !== op.desiredPolicy._id ||
              config.scoringUpdate.desiredPolicyRevision !== op.desiredPolicy.revision)
          )
            throw new Error('RECALCULATION_FACTS_CHANGED');
          // Write the catalog seal: concurrent creation/reopening and other publishers serialize here.
          const catalog =
            !op.seasonId || op.catalogCaptured
              ? await db.collection('seasonCatalogs').updateOne(
                  {
                    ...tenant,
                    pendingScoringOperationId: operationId,
                  },
                  { $inc: { fence: 1 } },
                  { session },
                )
              : undefined;
          if (catalog && catalog.matchedCount !== 1)
            throw new Error('RECALCULATION_CATALOG_CHANGED');
          const open = (await seasons.list(c.teamId, c.regionId, session)).filter(
            (s) =>
              !s.locked &&
              (!op.seasonId || s.seasonId === op.seasonId) &&
              (op.kind !== 'unlock-catchup' || op.seasons.some((p) => p.seasonId === s.seasonId)),
          );
          if (
            open.length !== op.seasons.length ||
            open.some((s) => !op.seasons.some((p) => p.seasonId === s.seasonId))
          )
            throw new Error('RECALCULATION_CATALOG_CHANGED');
          for (const progress of op.seasons) {
            await operations.assertSeason(c, progress, operationId, session);
            const pointer = open.find((s) => s.seasonId === progress.seasonId)?.publishedScoring;
            if (
              progress.status === 'published' &&
              (pointer?.generationId !== progress.generationId ||
                pointer.scoringPolicyId !== op.desiredPolicy._id ||
                pointer.scoringPolicyRevision !== op.desiredPolicy.revision)
            )
              throw new Error('RECALCULATION_FACTS_CHANGED');
          }
          const next = recalculationSchema.parse({
            ...op,
            version: op.version + 1,
            updatedAt: now(),
            status: 'publishing',
          });
          const progress = next.seasons.find((s) => s.status !== 'published');
          if (progress) {
            const season = open.find((s) => s.seasonId === progress.seasonId);
            if (!season) throw new Error('RECALCULATION_CATALOG_CHANGED');
            // The reviewed-preview capacity is 10,000 retained facts. Never scan unbounded history.
            if (progress.expectedCount > 10000) throw new Error('PUBLICATION_CAPACITY_EXCEEDED');
            const raw = await db
              .collection('entries')
              .find({ ...tenant, seasonId: progress.seasonId }, { session })
              .sort({ entryId: 1 })
              .limit(progress.expectedCount + 1)
              .toArray();
            const scores = (
              await db
                .collection('entryScoreGenerations')
                .find({ ...tenant, generationId: progress.generationId }, { session })
                .limit(progress.expectedCount + 1)
                .toArray()
            ).map((x) => stagedScoreSchema.parse(x));
            const revisions = (
              await db
                .collection('scoringRecalculationRevisions')
                .find({ ...tenant, operationId, generationId: progress.generationId }, { session })
                .limit(progress.expectedCount + 1)
                .toArray()
            ).map((x) => stagedRevisionSchema.parse(x));
            assertPublicationReady(progress, raw.length, scores.length, revisions.length);
            const entries = await publishedEntries(
              db,
              raw.map((value) => entrySchema.parse(value)),
              session,
            );
            assertGenerationMatchesFacts(entries, scores, revisions, op, progress.generationId);
            const pointer = {
              generationId: progress.generationId,
              scoringPolicyId: op.desiredPolicy._id,
              scoringPolicyRevision: op.desiredPolicy.revision,
            };
            const published = {
              ...season,
              ...(op.seasonEdit ?? {}),
              publishedScoring: pointer,
              ...(op.seasonId
                ? {
                    scoring: {
                      schemaVersion: 1 as const,
                      applied: {
                        scoringPolicyId: op.desiredPolicy._id,
                        scoringPolicyRevision: op.desiredPolicy.revision,
                        bands: op.desiredPolicy.bands,
                      },
                      desired: {
                        scoringPolicyId: op.desiredPolicy._id,
                        scoringPolicyRevision: op.desiredPolicy.revision,
                        bands: op.desiredPolicy.bands,
                      },
                    },
                  }
                : {}),
              version: season.version + 1,
              mutationFence: season.mutationFence + 1,
            };
            await seasons.update(season, published, session);
            if (op.seasonEdit)
              await seasons.audit(
                {
                  ...tenant,
                  seasonId: season.seasonId,
                  version: published.version,
                  operationKey: `scoring-details:${operationId}`,
                  action: 'configure',
                  actorUserId: op.confirmedBy,
                  reason: op.reason,
                  committedAt: now(),
                  before: season,
                  after: published,
                },
                session,
              );
            await db.collection('scoringPublications').insertOne(
              publicationSchema.parse({
                ...tenant,
                operationId,
                seasonId: season.seasonId,
                before: season.publishedScoring ?? null,
                after: pointer,
                actorUserId: c.actorUserId,
                reason: op.reason,
                committedAt: now(),
              }),
              { session },
            );
            await db
              .collection('ledgerReadCursors')
              .deleteMany({ ...tenant, seasonId: season.seasonId }, { session });
            await db.collection('scoreSummaryRefreshes').insertOne(
              refreshSchema.parse({
                ...tenant,
                operationId,
                seasonId: season.seasonId,
                phase: 'published',
                generationId: progress.generationId,
                actorUserId: c.actorUserId,
                status: 'pending',
                createdAt: now(),
              }),
              { session },
            );
            progress.status = 'published';
            progress.seasonVersion = published.version;
            progress.mutationFence = published.mutationFence;
          }
          if (next.seasons.every((s) => s.status === 'published')) {
            if (!op.seasonId)
              await (op.kind === 'unlock-catchup'
                ? configuration.completeScoringCatchup
                : configuration.completeScoringUpdate)(
                c,
                operationId,
                op.configurationRevision,
                op.desiredPolicy,
                session,
              );
            for (const p of next.seasons) {
              const released = await db.collection('seasons').updateOne(
                {
                  ...tenant,
                  seasonId: p.seasonId,
                  version: p.seasonVersion,
                  mutationFence: p.mutationFence,
                  pendingScoringOperationId: operationId,
                },
                { $unset: { pendingScoringOperationId: '' }, $inc: { mutationFence: 1 } },
                { session },
              );
              if (released.matchedCount !== 1) throw new Error('RECALCULATION_FACTS_CHANGED');
              p.mutationFence++;
              await db
                .collection('ledgerReadCursors')
                .deleteMany({ ...tenant, seasonId: p.seasonId }, { session });
              await db.collection('scoreSummaryRefreshes').insertOne(
                refreshSchema.parse({
                  ...tenant,
                  operationId,
                  seasonId: p.seasonId,
                  phase: 'completed',
                  generationId: p.generationId,
                  actorUserId: c.actorUserId,
                  status: 'pending',
                  createdAt: now(),
                }),
                { session },
              );
            }
            await db
              .collection('seasonCatalogs')
              .updateOne(
                { ...tenant, pendingScoringOperationId: operationId },
                { $unset: { pendingScoringOperationId: '' }, $inc: { fence: 1 } },
                { session },
              );
            next.status = 'completed';
            next.completedAt = now();
            next.completedBy = c.actorUserId;
          } else if (!op.seasonId)
            await configuration.setScoringUpdateStatus(c, operationId, 'publishing', session);
          await operations.replace(c, op, next, session);
          return next;
        });
      } catch (error) {
        // An incomplete staging call is a caller error, not a failed publication attempt.
        try {
          await transaction(c, async (session) => {
            const op = await operations.get(c, operationId, session);
            if (op.status !== 'staged' && op.status !== 'publishing') return;
            await operations.replace(
              c,
              op,
              {
                ...op,
                status: 'error',
                errorCode: 'PUBLICATION_FAILED',
                version: op.version + 1,
                updatedAt: now(),
              },
              session,
            );
            if (!op.seasonId)
              await configuration.setScoringUpdateStatus(c, operationId, 'error', session);
          });
        } catch {
          /* Retain durable fences if recording the error also fails. */
        }
        throw error;
      }
    },
  };
}
