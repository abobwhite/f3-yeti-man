import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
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
/** Ledger coordinator: preview/review never changes the applied configuration, scores or generations. */
export function createScoringPreviewProvider(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'withAdminCommit' | 'requireAdmin'
  >;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'rawConfiguration'>;
  now?: () => Date;
}) {
  const { contexts, configuration } = options,
    now = options.now ?? (() => new Date());
  const repository = createScoringPreviewRepository(options.db),
    policies = createScoringPolicyProposals(options.db);
  async function view(c: WorkspaceContext, session: ClientSession) {
    await contexts.requireAdmin(c, session);
    const config = await configuration.rawConfiguration(c, session);
    if (!config) throw new Error('SETUP_REQUIRED');
    const facts = await repository.facts(c, session);
    const factsHash = createHash('sha256')
      .update(
        JSON.stringify({
          config,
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
    if ((await view(c, session)).factsHash !== preview.factsHash)
      throw new Error('SCORING_PREVIEW_STALE');
    return preview;
  }
  return {
    async propose(
      c: WorkspaceContext,
      input: unknown,
      expectedConfigurationRevision: number,
      operationKey?: string,
    ) {
      const bands = validateScoringBands(input);
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        if (operationKey) {
          const existing = await repository.forOperation(c, operationKey, session);
          if (existing) {
            if (
              existing.configurationRevision !== expectedConfigurationRevision ||
              JSON.stringify(existing.policy.bands) !== JSON.stringify(bands)
            )
              throw new Error('SCORING_OPERATION_CONFLICT');
            return existing;
          }
        }
        const snapshot = await view(c, session);
        if (snapshot.config.revision !== expectedConfigurationRevision)
          throw new Error('CONFIGURATION_REVISION_CONFLICT');
        const seasons = snapshot.seasons
          .filter((s) => !s.locked)
          .map((season) => ({
            seasonId: season.seasonId,
            selector: season.selector,
            version: season.version,
            impact: scoringImpact(
              snapshot.entries.filter((e) => e.seasonId === season.seasonId),
              bands,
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
    async latest(c: WorkspaceContext) {
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        return repository.latest(c, session);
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
