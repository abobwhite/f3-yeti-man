import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { defaultChallengeThreshold } from '../../shared/challenge-threshold.ts';
import type { ScoringBand } from '../../shared/scoring-bands.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { entrySchema } from './entry-repository.ts';
import { queueSeasonSummaryRefresh } from './generation-refreshes.ts';
import { publishedEntries } from './published-scores.ts';
import { scoringImpact } from './scoring-preview-rules.ts';
import {
  createSeasonRepository,
  type Season,
  type SeasonInput,
  seasonInputSchema,
  seasonSchema,
} from './season-repository.ts';

type AdminBoundary = {
  assertActive(context: WorkspaceContext, session?: ClientSession): Promise<unknown>;
  requireAdmin(context: WorkspaceContext, session?: ClientSession): Promise<void>;
  withAdminCommit<T>(
    context: WorkspaceContext,
    action: (session: ClientSession) => Promise<T>,
  ): Promise<T>;
};

export function suggestWinterSeason(startYear: number, timezone: string): SeasonInput {
  if (!Number.isInteger(startYear) || startYear < 1000 || startYear > 9998)
    throw new RangeError('Invalid season year.');
  const endYear = startYear + 1;
  const februaryLastDay = new Date(Date.UTC(endYear, 2, 0)).getUTCDate();
  return {
    selector: `${startYear}-${endYear}`,
    label: `${startYear}–${endYear}`,
    startDate: `${startYear}-12-01`,
    endDate: `${endYear}-02-${februaryLastDay}`,
    timezone,
  };
}

function validateInput(input: unknown): SeasonInput {
  const value = seasonInputSchema.parse(input);
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.timezone });
  } catch {
    throw new RangeError('Enter a valid IANA timezone.');
  }
  return value;
}

function requireReason(reason: string): string {
  const value = reason.trim();
  if (!value) throw new Error('A reason is required.');
  return value;
}

export function createSeasonProvider(db: Db, admin: AdminBoundary, now = () => new Date()) {
  const repository = createSeasonRepository(db);
  const previewSchema = z.object({
    _id: z.uuid(),
    teamId: z.string(),
    regionId: z.uuid(),
    actorUserId: z.string(),
    seasonId: z.uuid(),
    version: z.number().int().positive(),
    mutationFence: z.number().int().nonnegative(),
    configurationRevision: z.number().int().nonnegative(),
    locked: z.boolean(),
    expiresAt: z.date(),
  });
  const previews = db.collection<z.infer<typeof previewSchema>>('seasonLockPreviews');
  const requestSchema = z.object({
    _id: z.uuid(),
    teamId: z.string(),
    regionId: z.uuid(),
    actorUserId: z.string(),
    reason: z.string().trim().min(1).max(500),
    status: z.enum(['queued', 'saved', 'failed']),
    createdAt: z.date(),
    outcome: z.string(),
    result: seasonSchema.optional(),
  });
  const requests = db.collection<z.infer<typeof requestSchema>>('seasonLockRequests');

  let ensurePolicy:
    | ((context: WorkspaceContext, season: Season, session: ClientSession) => Promise<Season>)
    | undefined;
  let readConfiguration:
    | ((
        context: WorkspaceContext,
        session: ClientSession,
      ) => Promise<
        | {
            revision: number;
            scoringPolicyId: string;
            scoringPolicyRevision: number;
            scoringBands?: readonly ScoringBand[];
            scoringUpdate?: { operationId: string };
          }
        | undefined
      >)
    | undefined;
  let unlockCatchup:
    | ((
        context: WorkspaceContext,
        season: Season,
        session: ClientSession,
        reason: string,
        operationKey: string,
      ) => Promise<string>)
    | undefined;

  async function catchupPreview(context: WorkspaceContext, season: Season, session: ClientSession) {
    if (season.scoring) {
      if (season.scoring.applied.scoringPolicyId !== season.scoring.desired.scoringPolicyId)
        throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
      return { catchupRequired: false };
    }
    const config = await readConfiguration?.(context, session);
    if (!config || !season.locked) return { catchupRequired: false };
    const raw = await db
      .collection('entries')
      .find(
        { teamId: context.teamId, regionId: context.regionId, seasonId: season.seasonId },
        { session },
      )
      .limit(10001)
      .toArray();
    if (raw.length > 10000) throw new Error('SCORING_PREVIEW_CAPACITY_EXCEEDED');
    const entries = await publishedEntries(
      db,
      raw.map((e) => entrySchema.parse(e)),
      session,
    );
    const catchupRequired = season.publishedScoring
      ? season.publishedScoring.scoringPolicyId !== config.scoringPolicyId ||
        season.publishedScoring.scoringPolicyRevision !== config.scoringPolicyRevision
      : entries.some(
          (e) =>
            e.scoringPolicyId !== config.scoringPolicyId ||
            e.scoringPolicyRevision !== config.scoringPolicyRevision,
        );
    if (catchupRequired && !config.scoringBands) throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
    return {
      catchupRequired,
      ...(catchupRequired && config.scoringBands
        ? { catchupImpact: scoringImpact(entries, config.scoringBands, season.completionThreshold) }
        : {}),
    };
  }
  async function read(context: WorkspaceContext) {
    assertWorkspaceContext(context);
    await admin.assertActive(context);
  }
  async function commit(
    context: WorkspaceContext,
    action: 'create' | 'configure' | 'lock' | 'unlock',
    seasonId: string | undefined,
    input: SeasonInput | undefined,
    locked: boolean | undefined,
    expectedVersion: number | undefined,
    operationKey: string,
    reason: string,
    previewId?: string,
    requestId?: string,
  ): Promise<Season> {
    assertWorkspaceContext(context);
    const validReason = requireReason(reason);
    if (!operationKey.trim()) throw new Error('An operation key is required.');
    const payload = createHash('sha256')
      .update(
        JSON.stringify({
          actor: context.actorUserId,
          action,
          seasonId,
          input,
          locked,
          expectedVersion,
          reason: validReason,
        }),
      )
      .digest('hex');
    try {
      return await admin.withAdminCommit(context, async (session) => {
        const priorOperation = await repository.operation(
          context.teamId,
          context.regionId,
          operationKey,
          session,
        );
        if (priorOperation) {
          if (priorOperation.payload !== payload) throw new Error('OPERATION_KEY_CONFLICT');
          const saved = seasonSchema.parse(priorOperation.result);
          if (requestId)
            await requests.updateOne(
              {
                _id: requestId,
                teamId: context.teamId,
                regionId: context.regionId,
                actorUserId: context.actorUserId,
                status: 'queued',
              },
              {
                $set: {
                  status: 'saved',
                  outcome: `Season ${saved.label} is now ${saved.locked ? 'locked' : 'open'}.`,
                  result: saved,
                },
              },
              { session },
            );
          return saved;
        }
        await repository.fenceCatalog(context.teamId, context.regionId, session);
        let before = seasonId
          ? await repository.get(context.teamId, context.regionId, seasonId, session)
          : null;
        if (before && ensurePolicy && !before.scoring)
          before = await ensurePolicy(context, before, session);
        if (before?.pendingScoringOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
        if (seasonId && !before) throw new Error('SEASON_NOT_FOUND');
        if (before && before.version !== expectedVersion) throw new Error('VERSION_CONFLICT');
        if (!before && expectedVersion !== undefined) throw new Error('VERSION_CONFLICT');
        if (action !== 'create' && !before) throw new Error('SEASON_NOT_FOUND');
        if (action === 'create' && before) throw new Error('SEASON_EXISTS');
        if (previewId) {
          const preview = previewSchema.parse(
            await previews.findOne(
              {
                _id: previewId,
                teamId: context.teamId,
                regionId: context.regionId,
                actorUserId: context.actorUserId,
              },
              { session },
            ),
          );
          const configuration = await readConfiguration?.(context, session);
          if (
            preview.expiresAt <= now() ||
            preview.seasonId !== seasonId ||
            preview.version !== before?.version ||
            preview.mutationFence !== before.mutationFence ||
            preview.locked !== locked ||
            preview.configurationRevision !== (configuration?.revision ?? 0)
          )
            throw new Error('SEASON_PREVIEW_STALE');
        }
        let needsCatchup = false;
        if (action === 'unlock' && before && !before.scoring) {
          const configuration = await readConfiguration?.(context, session);
          const outdated =
            configuration &&
            (before.publishedScoring
              ? before.publishedScoring.scoringPolicyId !== configuration.scoringPolicyId ||
                before.publishedScoring.scoringPolicyRevision !==
                  configuration.scoringPolicyRevision
              : await db.collection('entries').findOne(
                  {
                    teamId: context.teamId,
                    regionId: context.regionId,
                    seasonId: before.seasonId,
                    $or: [
                      { scoringPolicyId: { $ne: configuration.scoringPolicyId } },
                      { scoringPolicyRevision: { $ne: configuration.scoringPolicyRevision } },
                    ],
                  },
                  { session, projection: { _id: 1 } },
                ));
          if (outdated) {
            if (!unlockCatchup || !previewId) throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
            needsCatchup = true;
          }
        }
        if (action === 'configure' && before?.locked) throw new Error('SEASON_LOCKED');
        if (action === 'unlock' && !before?.locked) throw new Error('SEASON_ALREADY_OPEN');
        if (action === 'lock' && before?.locked) throw new Error('SEASON_ALREADY_LOCKED');
        if (action === 'create' || action === 'configure') {
          if (!input) throw new Error('Season configuration is required.');
          if (before && before.selector !== input.selector)
            throw new Error('SEASON_IDENTITY_CONFLICT');
          const overlap = await repository.overlap(
            context.teamId,
            context.regionId,
            input.startDate,
            input.endDate,
            seasonId,
            session,
          );
          if (overlap) throw new Error('SEASON_OVERLAP');
          if (before) {
            const excluded = await repository.retainedOutside(
              context.teamId,
              context.regionId,
              before.seasonId,
              input.startDate,
              input.endDate,
              session,
            );
            if (excluded.length)
              throw new Error(
                `SEASON_RETAINED_ENTRIES:${excluded.map((entry) => String(entry.entryId ?? entry._id)).join(',')}`,
              );
          }
        }
        const timestamp = now();
        const id = before?.seasonId ?? randomUUID();
        const after = seasonSchema.parse({
          ...(before ?? {}),
          ...(input ?? {}),
          ...(!before
            ? { completionThreshold: input?.completionThreshold ?? defaultChallengeThreshold }
            : {}),
          _id: id,
          teamId: context.teamId,
          regionId: context.regionId,
          seasonId: id,
          locked: locked ?? before?.locked ?? false,
          version: (before?.version ?? 0) + 1,
          mutationFence: (before?.mutationFence ?? 0) + 1,
          createdAt: before?.createdAt ?? timestamp,
          createdBy: before?.createdBy ?? context.actorUserId,
          updatedAt: timestamp,
          updatedBy: context.actorUserId,
        });
        if (before) await repository.update(before, after, session);
        else await repository.insert(after, session);
        if (needsCatchup && unlockCatchup) {
          const operationId = await unlockCatchup(
            context,
            after,
            session,
            validReason,
            `unlock-catchup:${operationKey}`,
          );
          z.uuid().parse(operationId);
          const fenced = await repository.get(
            context.teamId,
            context.regionId,
            after.seasonId,
            session,
          );
          const config = await readConfiguration?.(context, session);
          if (
            fenced?.pendingScoringOperationId !== operationId ||
            fenced.mutationFence !== after.mutationFence + 1 ||
            config?.scoringUpdate?.operationId !== operationId
          )
            throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
          after.pendingScoringOperationId = operationId;
          after.mutationFence++;
        }
        if (before && before.locked !== after.locked)
          await queueSeasonSummaryRefresh(db, context, after.seasonId, session, timestamp);
        await repository.audit(
          {
            teamId: context.teamId,
            regionId: context.regionId,
            seasonId: id,
            version: after.version,
            operationKey,
            action,
            actorUserId: context.actorUserId,
            reason: validReason,
            committedAt: timestamp,
            before,
            after,
          },
          session,
        );
        await repository.saveOperation(
          context.teamId,
          context.regionId,
          operationKey,
          payload,
          after,
          session,
        );
        if (requestId)
          await requests.updateOne(
            {
              _id: requestId,
              teamId: context.teamId,
              regionId: context.regionId,
              actorUserId: context.actorUserId,
              status: 'queued',
            },
            {
              $set: {
                status: 'saved',
                outcome: `Season ${after.label} is now ${after.locked ? 'locked' : 'open'}.`,
                result: after,
              },
            },
            { session },
          );
        return after;
      });
    } catch (error) {
      if (error instanceof Error && /E11000/.test(error.message))
        throw new Error('SEASON_SELECTOR_OR_OPERATION_CONFLICT');
      throw error;
    }
  }
  return {
    repository,
    async getSeason(context: WorkspaceContext, selector: string) {
      await read(context);
      return repository.bySelector(context.teamId, context.regionId, selector);
    },
    async findSeasonByDate(context: WorkspaceContext, localDate: string) {
      await read(context);
      return repository.byDate(context.teamId, context.regionId, localDate);
    },
    async listSeasons(context: WorkspaceContext) {
      await read(context);
      return repository.list(context.teamId, context.regionId);
    },
    async rawSeasonReadiness(context: WorkspaceContext) {
      await read(context);
      return (await repository.list(context.teamId, context.regionId)).length > 0;
    },
    async getSeasonLockPreview(context: WorkspaceContext, seasonId: string) {
      assertWorkspaceContext(context);
      await admin.requireAdmin(context);
      const season = await repository.get(context.teamId, context.regionId, seasonId);
      if (!season) throw new Error('SEASON_NOT_FOUND');
      if (season.pendingScoringOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
      return {
        season,
        ...(await repository.lockCounts(context.teamId, context.regionId, season, now())),
      };
    },
    registerSeasonPolicyMigration(migrate: NonNullable<typeof ensurePolicy>) {
      ensurePolicy = migrate;
    },
    registerConfigurationReader(reader: NonNullable<typeof readConfiguration>) {
      if (readConfiguration) throw new Error('Configuration reader already registered.');
      readConfiguration = reader;
    },
    async cancelSeasonLock(context: WorkspaceContext, previewId: string) {
      assertWorkspaceContext(context);
      await admin.requireAdmin(context);
      await admin.withAdminCommit(context, (session) =>
        previews.deleteOne(
          {
            _id: z.uuid().parse(previewId),
            teamId: context.teamId,
            regionId: context.regionId,
            actorUserId: context.actorUserId,
          },
          { session },
        ),
      );
    },
    registerUnlockCatchup(hook: NonNullable<typeof unlockCatchup>) {
      if (unlockCatchup) throw new Error('Unlock catch-up already registered.');
      unlockCatchup = hook;
    },
    async previewSeasonLock(context: WorkspaceContext, seasonId: string, locked: boolean) {
      z.uuid().parse(seasonId);
      return admin.withAdminCommit(context, async (session) => {
        let season = await repository.get(context.teamId, context.regionId, seasonId, session);
        if (!season) throw new Error('SEASON_NOT_FOUND');
        if (ensurePolicy && !season.scoring) season = await ensurePolicy(context, season, session);
        if (season.pendingScoringOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
        if (season.locked === locked)
          throw new Error(locked ? 'SEASON_ALREADY_LOCKED' : 'SEASON_ALREADY_OPEN');
        const configuration = await readConfiguration?.(context, session);
        const preview = previewSchema.parse({
          _id: randomUUID(),
          teamId: context.teamId,
          regionId: context.regionId,
          actorUserId: context.actorUserId,
          seasonId,
          version: season.version,
          mutationFence: season.mutationFence,
          configurationRevision: configuration?.revision ?? 0,
          locked,
          expiresAt: new Date(now().getTime() + 10 * 60_000),
        });
        await previews.insertOne(preview, { session });
        return {
          previewId: preview._id,
          season,
          locked,
          ...(!locked
            ? await catchupPreview(context, season, session)
            : { catchupRequired: false }),
          ...(await repository.lockCounts(
            context.teamId,
            context.regionId,
            season,
            now(),
            session,
          )),
        };
      });
    },
    async inspectSeasonLockPreview(context: WorkspaceContext, previewId: string) {
      return admin.withAdminCommit(context, async (session) => {
        const preview = previewSchema.parse(
          await previews.findOne(
            {
              _id: z.uuid().parse(previewId),
              teamId: context.teamId,
              regionId: context.regionId,
              actorUserId: context.actorUserId,
            },
            { session },
          ),
        );
        const season = await repository.get(
          context.teamId,
          context.regionId,
          preview.seasonId,
          session,
        );
        const config = await readConfiguration?.(context, session);
        if (
          !season ||
          preview.expiresAt <= now() ||
          preview.version !== season.version ||
          preview.mutationFence !== season.mutationFence ||
          preview.configurationRevision !== (config?.revision ?? 0)
        )
          throw new Error('SEASON_PREVIEW_STALE');
        return {
          previewId,
          season,
          locked: preview.locked,
          ...(await repository.lockCounts(
            context.teamId,
            context.regionId,
            season,
            now(),
            session,
          )),
          ...(!preview.locked
            ? await catchupPreview(context, season, session)
            : { catchupRequired: false }),
        };
      });
    },
    async queueSeasonLock(
      context: WorkspaceContext,
      previewId: string,
      reason: string,
      enqueue: (
        context: WorkspaceContext,
        input: { operationKey: string; type: string; payloadRef: string },
        session: ClientSession,
      ) => Promise<unknown>,
    ) {
      assertWorkspaceContext(context);
      const validReason = z.string().trim().min(1).max(500).parse(reason);
      return admin.withAdminCommit(context, async (session) => {
        const scope = {
          _id: z.uuid().parse(previewId),
          teamId: context.teamId,
          regionId: context.regionId,
          actorUserId: context.actorUserId,
        };
        const prior = await requests.findOne(scope, { session });
        if (prior) {
          const parsed = requestSchema.parse(prior);
          if (parsed.reason !== validReason) throw new Error('OPERATION_KEY_CONFLICT');
          return parsed;
        }
        const preview = previewSchema.parse(await previews.findOne(scope, { session }));
        if (preview.expiresAt <= now()) throw new Error('SEASON_PREVIEW_STALE');
        const request = requestSchema.parse({
          ...scope,
          reason: validReason,
          status: 'queued',
          createdAt: now(),
          outcome: 'Season status change is queued.',
        });
        await requests.insertOne(request, { session });
        await enqueue(
          context,
          { operationKey: `season-lock:${previewId}`, type: 'season-lock', payloadRef: previewId },
          session,
        );
        return request;
      });
    },
    async seasonLockRequest(job: { teamId: string; regionId: string; payloadRef: string }) {
      return requestSchema.parse(
        await requests.findOne({
          _id: z.uuid().parse(job.payloadRef),
          teamId: job.teamId,
          regionId: job.regionId,
        }),
      );
    },
    async latestSeasonLockRequest(context: WorkspaceContext) {
      assertWorkspaceContext(context);
      await admin.requireAdmin(context);
      const raw = await requests.findOne(
        { teamId: context.teamId, regionId: context.regionId, actorUserId: context.actorUserId },
        { sort: { createdAt: -1, _id: -1 } },
      );
      return raw ? requestSchema.parse(raw) : undefined;
    },
    async commitSeasonLockRequest(context: WorkspaceContext, requestId: string) {
      assertWorkspaceContext(context);
      const scope = {
        _id: z.uuid().parse(requestId),
        teamId: context.teamId,
        regionId: context.regionId,
        actorUserId: context.actorUserId,
      };
      await admin.assertActive(context);
      const request = requestSchema.parse(await requests.findOne(scope));
      if (request.status !== 'queued') return request;
      try {
        const preview = previewSchema.parse(await previews.findOne(scope));
        await commit(
          context,
          preview.locked ? 'lock' : 'unlock',
          preview.seasonId,
          undefined,
          preview.locked,
          preview.version,
          `season-preview:${preview._id}`,
          request.reason,
          preview._id,
          request._id,
        );
      } catch (error) {
        await requests.updateOne(
          { ...scope, status: 'queued' },
          {
            $set: {
              status: 'failed',
              outcome: error instanceof Error ? error.message : 'SEASON_CHANGE_FAILED',
            },
          },
        );
      }
      return requestSchema.parse(await requests.findOne(scope));
    },
    async confirmSeasonLock(context: WorkspaceContext, previewId: string, reason: string) {
      assertWorkspaceContext(context);
      await admin.requireAdmin(context);
      const preview = previewSchema.parse(
        await previews.findOne({
          _id: z.uuid().parse(previewId),
          teamId: context.teamId,
          regionId: context.regionId,
          actorUserId: context.actorUserId,
        }),
      );
      return commit(
        context,
        preview.locked ? 'lock' : 'unlock',
        preview.seasonId,
        undefined,
        preview.locked,
        preview.version,
        `season-preview:${preview._id}`,
        reason,
        preview._id,
      );
    },
    configureSeason(
      context: WorkspaceContext,
      input: unknown,
      expectedVersion: number | undefined,
      operationKey: string,
      reason: string,
      seasonId?: string,
    ) {
      return commit(
        context,
        seasonId ? 'configure' : 'create',
        seasonId,
        validateInput(input),
        undefined,
        expectedVersion,
        operationKey,
        reason,
      );
    },
    setSeasonLock(
      context: WorkspaceContext,
      seasonId: string,
      locked: boolean,
      expectedVersion: number,
      operationKey: string,
      reason: string,
    ) {
      return commit(
        context,
        locked ? 'lock' : 'unlock',
        seasonId,
        undefined,
        locked,
        expectedVersion,
        operationKey,
        reason,
      );
    },
  };
}

export type SeasonAdminPanel = {
  list(context: WorkspaceContext): Promise<Season[]>;
  lockPreview: ReturnType<typeof createSeasonProvider>['getSeasonLockPreview'];
  configure: ReturnType<typeof createSeasonProvider>['configureSeason'];
  setLock: ReturnType<typeof createSeasonProvider>['setSeasonLock'];
};

export function registerSeasonAdminPanel(
  register: (panel: SeasonAdminPanel) => void,
  provider: ReturnType<typeof createSeasonProvider>,
): void {
  register({
    list: provider.listSeasons,
    lockPreview: provider.getSeasonLockPreview,
    configure: provider.configureSeason,
    setLock: provider.setSeasonLock,
  });
}
