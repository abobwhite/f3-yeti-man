import type { ClientSession, Db } from 'mongodb';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  AdminProposal,
  WizardSeason,
} from '../workspace-foundation/configuration-wizard/types.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { seasonInputSchema, seasonSchema } from './season-repository.ts';
import type { createSeasonProvider } from './seasons.ts';

/** Ledger-owned bridge: foundation never reads competition collections or owns season writes. */
export function createAdminConfiguration(
  db: Db,
  contexts: ReturnType<typeof createWorkspaceContextProvider>,
  configuration: ReturnType<typeof createConfigurationProvider>,
  seasons: ReturnType<typeof createSeasonProvider>,
) {
  const repository = seasons.repository;
  const scope = (c: WorkspaceContext) => ({ teamId: c.teamId, regionId: c.regionId });
  const hasEntries = async (c: WorkspaceContext, session?: ClientSession) =>
    !!(await db.collection('entries').findOne(scope(c), { session, projection: { _id: 1 } }));
  configuration.registerHistoryCheck(hasEntries);
  return {
    prepare: configuration.prepareConfiguration,
    async load(context: WorkspaceContext) {
      await contexts.requireAdmin(context);
      const current = await configuration.rawConfiguration(context);
      const catalog = await seasons.listSeasons(context);
      return {
        configuration: current,
        seasons: catalog.map(
          (s) =>
            ({
              id: s.seasonId,
              selector: s.selector,
              label: s.label,
              startDate: s.startDate,
              endDate: s.endDate,
              version: s.version,
              locked: s.locked,
            }) satisfies WizardSeason,
        ),
        scoringReadOnly: await hasEntries(context),
      };
    },
    async save(context: WorkspaceContext, proposal: AdminProposal, session: ClientSession) {
      await contexts.requireAdmin(context, session);
      // Configuration's document is also the entry-write fence, so a concurrent first entry
      // cannot slip between the history check and a scoring/timezone change.
      await configuration.persistConfiguration(
        context,
        proposal.configuration,
        proposal.expectedRevision || undefined,
        session,
      );
      await repository.fenceCatalog(context.teamId, context.regionId, session);
      const before = await repository.list(context.teamId, context.regionId, session);
      const versions = (items: { id: string; version: number }[]) =>
        JSON.stringify(
          items
            .map((x) => [x.id, x.version])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        );
      if (
        versions(before.map((s) => ({ id: s.seasonId, version: s.version }))) !==
        versions(proposal.expectedSeasons)
      )
        throw new Error('SEASON_CATALOG_CONFLICT');
      if (proposal.seasons.length === 0) throw new Error('SEASON_REQUIRED');
      if (
        new Set(proposal.seasons.map((s) => s.id)).size !== proposal.seasons.length ||
        new Set(proposal.seasons.map((s) => s.selector)).size !== proposal.seasons.length
      )
        throw new Error('DUPLICATE_SEASON');
      const inputs = proposal.seasons.map((s) => ({
        ...s,
        ...seasonInputSchema.parse({ ...s, timezone: proposal.configuration.timezone }),
      }));
      for (const [i, s] of inputs.entries())
        for (const other of inputs.slice(i + 1))
          if (s.startDate <= other.endDate && s.endDate >= other.startDate)
            throw new Error('SEASON_OVERLAP');
      for (const old of before) {
        const next = inputs.find((s) => s.id === old.seasonId);
        if (!next) {
          if (old.locked) throw new Error('SEASON_LOCKED');
          if (
            await db
              .collection('entries')
              .findOne(
                { ...scope(context), seasonId: old.seasonId },
                { session, projection: { _id: 1 } },
              )
          )
            throw new Error('SEASON_HAS_HISTORY');
          await repository.remove(old, session);
          await repository.audit(
            {
              ...scope(context),
              seasonId: old.seasonId,
              version: old.version + 1,
              operationKey: `admin-remove:${old.seasonId}:${old.version}`,
              action: 'remove',
              actorUserId: context.actorUserId,
              reason: 'Admin configuration review',
              committedAt: new Date(),
              before: old,
              after: null,
            },
            session,
          );
        }
      }
      for (const input of inputs) {
        const old = before.find((s) => s.seasonId === input.id);
        if (old && old.selector !== input.selector) throw new Error('SEASON_IDENTITY_CONFLICT');
        if (
          old &&
          ['label', 'startDate', 'endDate', 'timezone'].every(
            (k) => old[k as keyof typeof old] === input[k as keyof typeof input],
          )
        )
          continue;
        if (old?.locked) throw new Error('SEASON_LOCKED');
        if (old) {
          const impacted = await repository.retainedOutside(
            context.teamId,
            context.regionId,
            old.seasonId,
            input.startDate,
            input.endDate,
            session,
          );
          if (impacted.length)
            throw new Error(
              `SEASON_RETAINED_ENTRIES:${impacted.map((entry) => String(entry.entryId ?? entry._id)).join(',')}`,
            );
        }
        const timestamp = new Date();
        const next = seasonSchema.parse({
          ...input,
          _id: input.id,
          ...scope(context),
          seasonId: input.id,
          locked: old?.locked ?? false,
          version: (old?.version ?? 0) + 1,
          mutationFence: (old?.mutationFence ?? 0) + 1,
          createdAt: old?.createdAt ?? timestamp,
          createdBy: old?.createdBy ?? context.actorUserId,
          updatedAt: timestamp,
          updatedBy: context.actorUserId,
        });
        if (old) await repository.update(old, next, session);
        else await repository.insert(next, session);
        await repository.audit(
          {
            ...scope(context),
            seasonId: next.seasonId,
            version: next.version,
            operationKey: `admin-season:${next.seasonId}:${next.version}`,
            action: old ? 'configure' : 'create',
            actorUserId: context.actorUserId,
            reason: 'Admin configuration review',
            committedAt: timestamp,
            before: old ?? null,
            after: next,
          },
          session,
        );
      }
    },
  };
}
