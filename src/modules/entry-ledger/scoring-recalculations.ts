import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { nextCheckpoint, retryRecalculation, stageEntryScore } from './recalculation-batches.ts';
import {
  createScoreGenerationRepository,
  type Recalculation,
  recalculationSchema,
} from './score-generations.ts';
import type { createScoringPreviewProvider } from './scoring-preview.ts';
import { createSeasonRepository, type Season } from './season-repository.ts';

/** T19A stages only. T19B owns publication; T20 owns the admin application UI/worker. */
export function createScoringRecalculations(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'requireAdmin' | 'withAdminCommit'
  >;
  configuration: Pick<
    ReturnType<typeof createConfigurationProvider>,
    'rawConfiguration' | 'beginScoringUpdate' | 'setScoringUpdateStatus'
  >;
  previews: Pick<ReturnType<typeof createScoringPreviewProvider>, 'requireCurrent'>;
  now?: () => Date;
}) {
  const { contexts, configuration, previews } = options,
    now = options.now ?? (() => new Date());
  const repository = createScoreGenerationRepository(options.db),
    seasons = createSeasonRepository(options.db);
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
  async function assertOperation(c: WorkspaceContext, op: Recalculation, session: ClientSession) {
    if (op.seasonId) {
      const season = await seasons.get(c.teamId, c.regionId, op.seasonId, session);
      if (
        season?.pendingScoringOperationId !== op._id ||
        season.scoring?.desired.scoringPolicyId !== op.desiredPolicy._id
      )
        throw new Error('RECALCULATION_FACTS_CHANGED');
      return;
    }
    const config = await configuration.rawConfiguration(c, session);
    if (
      config?.scoringUpdate?.operationId !== op._id ||
      config.scoringPolicyId !== op.publishedPolicyId ||
      config.scoringPolicyRevision !== op.publishedPolicyRevision ||
      config.scoringUpdate.desiredPolicyId !== op.desiredPolicy._id
    )
      throw new Error('RECALCULATION_FACTS_CHANGED');
  }
  return {
    async get(c: WorkspaceContext, id: string) {
      await contexts.requireAdmin(c);
      return repository.get(c, id);
    },
    async latest(c: WorkspaceContext, seasonId?: string) {
      await contexts.requireAdmin(c);
      const raw = await options.db.collection('scoringRecalculations').findOne(
        {
          teamId: c.teamId,
          regionId: c.regionId,
          ...(seasonId
            ? {
                $or: [{ seasonId }, { seasonId: { $exists: false }, 'seasons.seasonId': seasonId }],
              }
            : {}),
        },
        { sort: { createdAt: -1, _id: -1 } },
      );
      return raw ? recalculationSchema.parse(raw) : undefined;
    },
    /** Called after the explicit unlock write, in its shared transaction. */
    async startUnlockCatchup(
      c: WorkspaceContext,
      season: Season,
      session: ClientSession,
      reason: string,
      operationKey: string,
    ) {
      await contexts.requireAdmin(c, session);
      const config = await configuration.rawConfiguration(c, session);
      if (!config) throw new Error('SETUP_REQUIRED');
      const operationId = randomUUID();
      const expectedCount = await options.db
        .collection('entries')
        .countDocuments(
          { teamId: c.teamId, regionId: c.regionId, seasonId: season.seasonId },
          { session },
        );
      if (expectedCount > 10000) throw new Error('SCORING_PREVIEW_CAPACITY_EXCEEDED');
      await repository.captureCatalog(c, operationId, session);
      await repository.captureSeason(
        c,
        season.seasonId,
        season.version,
        season.mutationFence,
        operationId,
        session,
      );
      const status = 'staging' as const;
      const timestamp = now();
      const op = recalculationSchema.parse({
        _id: operationId,
        teamId: c.teamId,
        regionId: c.regionId,
        operationKey,
        kind: 'unlock-catchup',
        previewId: randomUUID(),
        confirmedBy: c.actorUserId,
        reason,
        publishedPolicyId: config.scoringPolicyId,
        publishedPolicyRevision: config.scoringPolicyRevision,
        desiredPolicy: {
          _id: config.scoringPolicyId,
          teamId: c.teamId,
          regionId: c.regionId,
          revision: config.scoringPolicyRevision,
          bands: config.scoringBands,
          authorUserId: c.actorUserId,
          createdAt: timestamp,
          basePolicyId: config.scoringPolicyId,
          basePolicyRevision: config.scoringPolicyRevision,
        },
        configurationRevision: config.revision,
        seasons: [
          {
            seasonId: season.seasonId,
            generationId: randomUUID(),
            seasonVersion: season.version,
            mutationFence: season.mutationFence + 1,
            expectedCount,
            stagedCount: 0,
            status: 'pending',
          },
        ],
        status,
        version: 1,
        retryCount: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      });
      await configuration.beginScoringUpdate(
        c,
        config.revision,
        {
          operationId,
          desiredPolicyId: config.scoringPolicyId,
          desiredPolicyRevision: config.scoringPolicyRevision,
          status,
        },
        session,
      );
      await repository.insert(c, op, session);
      return op;
    },
    async start(c: WorkspaceContext, previewId: string, reason: string, operationKey: string) {
      const input = z
        .object({
          previewId: z.uuid(),
          reason: z.string().trim().min(1).max(500),
          operationKey: z.string().trim().min(1).max(200),
        })
        .parse({ previewId, reason, operationKey });
      const operationId = randomUUID();
      return transaction(c, async (session) => {
        const existing = await repository.byKey(c, input.operationKey, session);
        if (existing) {
          if (
            existing.previewId !== input.previewId ||
            existing.reason !== input.reason ||
            existing.confirmedBy !== c.actorUserId
          )
            throw new Error('RECALCULATION_OPERATION_CONFLICT');
          return existing;
        }
        const preview = await previews.requireCurrent(c, input.previewId, session);
        if (preview.status !== 'reviewed') throw new Error('SCORING_REVIEW_REQUIRED');
        const config = await configuration.rawConfiguration(c, session);
        if (!config) throw new Error('SETUP_REQUIRED');
        if (!preview.seasonId || preview.seasonEdit)
          await repository.captureCatalog(c, operationId, session);
        const catalog = await seasons.list(c.teamId, c.regionId, session);
        if (preview.seasonEdit && preview.seasonId) {
          const edit = preview.seasonEdit;
          if (
            await seasons.overlap(
              c.teamId,
              c.regionId,
              edit.startDate,
              edit.endDate,
              preview.seasonId,
              session,
            )
          )
            throw new Error('SEASON_OVERLAP');
          if (
            (
              await seasons.retainedOutside(
                c.teamId,
                c.regionId,
                preview.seasonId,
                edit.startDate,
                edit.endDate,
                session,
              )
            ).length
          )
            throw new Error('SEASON_RETAINED_ENTRIES');
        }
        if (!preview.seasonId && catalog.some((s) => s.scoring))
          throw new Error('LEGACY_SCORING_PREVIEW_REQUIRES_REVIEW');
        const progress = [];
        for (const season of catalog.filter(
          (s) => !s.locked && (!preview.seasonId || s.seasonId === preview.seasonId),
        )) {
          const reviewed = preview.seasons.find((s) => s.seasonId === season.seasonId);
          if (!reviewed || reviewed.version !== season.version)
            throw new Error('SCORING_PREVIEW_STALE');
          await repository.captureSeason(
            c,
            season.seasonId,
            season.version,
            season.mutationFence,
            operationId,
            session,
          );
          progress.push({
            seasonId: season.seasonId,
            generationId: randomUUID(),
            seasonVersion: season.version,
            mutationFence: season.mutationFence + 1,
            expectedCount: reviewed.impact.retainedEntries,
            stagedCount: 0,
            status: 'pending' as const,
          });
        }
        const status = progress.length ? ('staging' as const) : ('staged' as const);
        if (preview.seasonId) {
          const selected = catalog.find((s) => s.seasonId === preview.seasonId);
          if (!selected?.scoring) throw new Error('SEASON_POLICY_MIGRATION_REQUIRED');
          await options.db.collection('seasons').updateOne(
            {
              teamId: c.teamId,
              regionId: c.regionId,
              seasonId: selected.seasonId,
              pendingScoringOperationId: operationId,
            },
            {
              $set: {
                'scoring.desired': {
                  scoringPolicyId: preview.policy._id,
                  scoringPolicyRevision: preview.policy.revision,
                  bands: preview.policy.bands,
                },
              },
            },
            { session },
          );
        } else
          await configuration.beginScoringUpdate(
            c,
            preview.configurationRevision,
            {
              operationId,
              desiredPolicyId: preview.policy._id,
              desiredPolicyRevision: preview.policy.revision,
              status,
            },
            session,
          );
        const timestamp = now();
        const op = recalculationSchema.parse({
          _id: operationId,
          teamId: c.teamId,
          regionId: c.regionId,
          operationKey: input.operationKey,
          ...(preview.seasonEdit ? { seasonEdit: preview.seasonEdit, catalogCaptured: true } : {}),
          ...(preview.seasonId
            ? {
                seasonId: preview.seasonId,
                seasonLabel: preview.seasonLabel,
                seasonStartDate: preview.seasonStartDate,
                seasonEndDate: preview.seasonEndDate,
              }
            : {}),
          previewId: input.previewId,
          confirmedBy: c.actorUserId,
          reason: input.reason,
          publishedPolicyId: config.scoringPolicyId,
          publishedPolicyRevision: config.scoringPolicyRevision,
          desiredPolicy: preview.policy,
          configurationRevision: preview.configurationRevision,
          seasons: progress,
          status,
          version: 1,
          retryCount: 0,
          createdAt: timestamp,
          updatedAt: timestamp,
        });
        await repository.insert(c, op, session);
        return op;
      });
    },
    async stageNext(c: WorkspaceContext, operationId: string, size = 100) {
      z.uuid().parse(operationId);
      z.number().int().min(1).max(500).parse(size);
      try {
        return await transaction(c, async (session) => {
          const op = await repository.get(c, operationId, session);
          if (['staged', 'publishing', 'completed'].includes(op.status)) return op;
          await assertOperation(c, op, session);
          if (op.status === 'error') throw new Error('RECALCULATION_RESUME_REQUIRED');
          const index = op.seasons.findIndex((s) => s.status === 'pending'),
            progress = op.seasons[index];
          if (!progress) throw new Error('RECALCULATION_CHECKPOINT_INVALID');
          await repository.assertSeason(c, progress, operationId, session);
          const rows = await repository.batch(
              c,
              progress.seasonId,
              progress.cursor,
              size + 1,
              session,
            ),
            batch = rows.slice(0, size);
          const checkpoint = nextCheckpoint(
            progress,
            batch.map((e) => e.entryId),
            rows.length <= size,
          );
          const timestamp = now();
          for (const entry of batch) {
            const staged = stageEntryScore(
              entry,
              op.desiredPolicy,
              {
                operationId,
                generationId: progress.generationId,
                actorUserId: op.confirmedBy,
                reason: op.reason,
              },
              timestamp,
            );
            await repository.stage(c, staged.score, staged.revision, session);
          }
          const updated = [...op.seasons];
          updated[index] = { ...progress, ...checkpoint };
          const status = updated.every((s) => s.status === 'staged')
            ? ('staged' as const)
            : ('staging' as const);
          const next = recalculationSchema.parse({
            ...op,
            seasons: updated,
            status,
            version: op.version + 1,
            updatedAt: timestamp,
          });
          await repository.replace(c, op, next, session);
          if (!op.seasonId)
            await configuration.setScoringUpdateStatus(c, operationId, status, session);
          return next;
        });
      } catch (error) {
        try {
          await transaction(c, async (session) => {
            const op = await repository.get(c, operationId, session);
            if (op.status !== 'staging') return;
            await repository.replace(
              c,
              op,
              {
                ...op,
                status: 'error',
                errorCode: 'RECALCULATION_BATCH_FAILED',
                version: op.version + 1,
                updatedAt: now(),
              },
              session,
            );
            if (!op.seasonId)
              await configuration.setScoringUpdateStatus(c, operationId, 'error', session);
          });
        } catch {
          /* Keep every durable fence when error recording is unavailable. */
        }
        throw error;
      }
    },
    async resume(c: WorkspaceContext, operationId: string) {
      return transaction(c, async (session) => {
        const op = await repository.get(c, operationId, session);
        await assertOperation(c, op, session);
        const retryCount = retryRecalculation(op.status, op.retryCount);
        const { errorCode: _error, ...previous } = op;
        let status: 'staging' | 'staged' | 'publishing' = 'staged';
        if (op.seasons.some((s) => s.status === 'pending')) status = 'staging';
        else if (op.seasons.some((s) => s.status === 'published')) status = 'publishing';
        const next = recalculationSchema.parse({
          ...previous,
          status,
          retryCount,
          version: op.version + 1,
          updatedAt: now(),
        });
        await repository.replace(c, op, next, session);
        if (!op.seasonId)
          await configuration.setScoringUpdateStatus(c, operationId, status, session);
        return next;
      });
    },
  };
}
