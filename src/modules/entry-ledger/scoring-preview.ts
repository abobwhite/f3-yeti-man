import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { defaultChallengeThreshold } from '../../shared/challenge-threshold.ts';
import { validateScoringBands } from '../../shared/scoring-bands.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { createScoringPolicyProposals } from '../workspace-foundation/scoring-policies.ts';
import { sumPoints } from './scoring.ts';
import {
  createScoringPreviewRepository,
  scoringPreviewSchema,
} from './scoring-preview-repository.ts';
import { scoringImpact } from './scoring-preview-rules.ts';
import { seasonPolicyConfiguration } from './season-policy.ts';
import { migrateSeasonPolicy } from './season-policy-migration.ts';
import { createSeasonRepository, seasonInputSchema } from './season-repository.ts';
/** Ledger coordinator: preview/review never changes the applied configuration, scores or generations. */
export function createScoringPreviewProvider(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'withAdminCommit' | 'requireAdmin'
  >;
  configuration: Pick<
    ReturnType<typeof createConfigurationProvider>,
    'rawConfiguration' | 'readScoringPolicy'
  >;
  now?: () => Date;
  seasonDateEffects?(
    c: WorkspaceContext,
    seasonId: string,
    bounds: { startDate: string; endDate: string },
    session: ClientSession,
  ): Promise<string>;
}) {
  const { contexts, configuration } = options,
    now = options.now ?? (() => new Date());
  const repository = createScoringPreviewRepository(options.db),
    policies = createScoringPolicyProposals(options.db);
  async function view(c: WorkspaceContext, session: ClientSession, seasonId?: string) {
    await contexts.requireAdmin(c, session);
    let config = await configuration.rawConfiguration(c, session);
    if (!config) throw new Error('SETUP_REQUIRED');
    if (seasonId) {
      const selected = await createSeasonRepository(options.db).get(
        c.teamId,
        c.regionId,
        seasonId,
        session,
      );
      if (!selected) throw new Error('SEASON_NOT_FOUND');
      if (selected.locked) throw new Error('SEASON_LOCKED');
      const migrated = await migrateSeasonPolicy(
        options.db,
        c,
        selected,
        config,
        session,
        configuration.readScoringPolicy,
      );
      config = seasonPolicyConfiguration(config, migrated.scoring);
    }
    const facts = await repository.facts(c, session, seasonId);
    const factsHash = createHash('sha256')
      .update(
        JSON.stringify({
          config: seasonId ? { timezone: config.timezone, aos: config.aos } : config,
          seasons: facts.seasons,
          entries: facts.entries,
          lockedCounts: facts.lockedCounts,
        }),
      )
      .digest('hex');
    return { ...facts, config, factsHash };
  }
  /** T19/T20 call this within their application transaction before acquiring scoring fences. */
  async function requireCurrent(c: WorkspaceContext, id: string, session: ClientSession) {
    const preview = await repository.get(c, id, session);
    if (preview.status === 'cancelled' || preview.expiresAt <= now())
      throw new Error('SCORING_PREVIEW_EXPIRED_OR_CANCELLED');
    if ((await view(c, session, preview.seasonId)).factsHash !== preview.factsHash)
      throw new Error('SCORING_PREVIEW_STALE');
    return preview;
  }
  return {
    async propose(
      c: WorkspaceContext,
      input: unknown,
      expectedConfigurationRevision: number,
      operationKey?: string,
      seasonId?: string,
      editorDraftId?: string,
      editorDraftVersion?: number,
      rawSeasonEdit?: unknown,
    ) {
      const bands = validateScoringBands(input);
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        if (operationKey) {
          const existing = await repository.forOperation(c, operationKey, session);
          if (existing) {
            if (
              existing.seasonId !== seasonId ||
              existing.configurationRevision !== expectedConfigurationRevision ||
              JSON.stringify(existing.policy.bands) !== JSON.stringify(bands)
            )
              throw new Error('SCORING_OPERATION_CONFLICT');
            return existing;
          }
        }
        const snapshot = await view(c, session, seasonId);
        if (snapshot.config.revision !== expectedConfigurationRevision)
          throw new Error('CONFIGURATION_REVISION_CONFLICT');
        let seasonEdit = rawSeasonEdit ? seasonInputSchema.parse(rawSeasonEdit) : undefined;
        if (seasonEdit) {
          const selected = snapshot.seasons.find((s) => s.seasonId === seasonId);
          if (
            !selected ||
            selected.selector !== seasonEdit.selector ||
            selected.timezone !== seasonEdit.timezone
          )
            throw new Error('SEASON_IDENTITY_CONFLICT');
          const repository = createSeasonRepository(options.db);
          if (
            await repository.overlap(
              c.teamId,
              c.regionId,
              seasonEdit.startDate,
              seasonEdit.endDate,
              selected.seasonId,
              session,
            )
          )
            throw new Error('SEASON_OVERLAP');
          if (
            (
              await repository.retainedOutside(
                c.teamId,
                c.regionId,
                selected.seasonId,
                seasonEdit.startDate,
                seasonEdit.endDate,
                session,
              )
            ).length
          )
            throw new Error('SEASON_RETAINED_ENTRIES');
          const proposedDetails = seasonEdit;
          const thresholdChanged =
            (proposedDetails.completionThreshold ??
              selected.completionThreshold ??
              defaultChallengeThreshold) !==
            (selected.completionThreshold ?? defaultChallengeThreshold);
          if (
            !thresholdChanged &&
            ['label', 'startDate', 'endDate'].every(
              (k) =>
                selected[k as keyof typeof selected] ===
                proposedDetails[k as keyof typeof proposedDetails],
            )
          )
            seasonEdit = undefined;
        }
        const seasons = snapshot.seasons
          .filter((s) => !s.locked)
          .map((season) => ({
            seasonId: season.seasonId,
            selector: season.selector,
            version: season.version,
            impact: scoringImpact(
              snapshot.entries.filter((e) => e.seasonId === season.seasonId),
              bands,
              season.completionThreshold,
              season.seasonId === seasonId
                ? (seasonEdit?.completionThreshold ?? season.completionThreshold)
                : season.completionThreshold,
            ),
          }));
        // Reject overflow in regional attendance totals as well as individual/season totals.
        sumPoints(seasons.map((s) => s.impact.newTotal));
        const timestamp = now();
        const policy = await policies.save(c, bands, snapshot.config, session, timestamp);
        const preview = scoringPreviewSchema.parse({
          _id: randomUUID(),
          teamId: c.teamId,
          regionId: c.regionId,
          actorUserId: c.actorUserId,
          createdAt: timestamp,
          expiresAt: new Date(timestamp.getTime() + 15 * 60_000),
          policy,
          ...(seasonEdit ? { seasonEdit } : {}),
          ...(seasonEdit && seasonId && options.seasonDateEffects
            ? {
                schedulingImpact: await options.seasonDateEffects(c, seasonId, seasonEdit, session),
              }
            : {}),
          ...(seasonId
            ? {
                seasonId,
                ...(editorDraftId ? { editorDraftId, editorDraftVersion } : {}),
                seasonLabel: snapshot.seasons[0]?.label,
                seasonStartDate: snapshot.seasons[0]?.startDate,
                seasonEndDate: snapshot.seasons[0]?.endDate,
                seasonCompletionThreshold:
                  snapshot.seasons[0]?.completionThreshold ?? defaultChallengeThreshold,
                aoLabels: Object.fromEntries(snapshot.config.aos.map((a) => [a.aoId, a.name])),
              }
            : {}),
          configurationRevision: snapshot.config.revision,
          factsHash: snapshot.factsHash,
          status: 'proposed',
          ...(operationKey ? { operationKey } : {}),
          oldBands: snapshot.config.scoringBands,
          seasons,
          excludedLockedSeasons: snapshot.seasons
            .filter((s) => s.locked)
            .map((s) => ({
              seasonId: s.seasonId,
              selector: s.selector,
              retainedEntries: snapshot.lockedCounts[s.seasonId] ?? 0,
            })),
        });
        await repository.insert(preview, session);
        return preview;
      });
    },
    requireCurrent,
    async retained(c: WorkspaceContext, id: string) {
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        return repository.get(c, id, session);
      });
    },
    async latest(c: WorkspaceContext, seasonId?: string) {
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        return repository.latest(c, session, seasonId);
      });
    },
    async inspect(c: WorkspaceContext, id: string) {
      return contexts.withAdminCommit(c, (session) => requireCurrent(c, id, session));
    },
    async review(c: WorkspaceContext, id: string, operationKey?: string) {
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        const saved = await repository.get(c, id, session);
        if (operationKey && saved.reviewOperationKey === operationKey) return saved;
        const preview = await requireCurrent(c, id, session);
        if (operationKey) await repository.markReviewedOperation(c, id, operationKey, session);
        if (preview.status === 'proposed') await repository.transition(c, id, 'reviewed', session);
        return { ...preview, status: 'reviewed' as const };
      });
    },
    async cancel(c: WorkspaceContext, id: string) {
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        const preview = await repository.get(c, id, session);
        if (preview.status === 'cancelled') return;
        if (preview.status !== 'proposed') throw new Error('SCORING_PREVIEW_STALE');
        await repository.transition(c, id, 'cancelled', session);
      });
    },
  };
}
