import type { ClientSession, Db } from 'mongodb';
import { defaultChallengeThreshold } from '../../shared/challenge-threshold.ts';
import type { AdminSettingsProvider } from '../workspace-foundation/admin-settings.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  AdminProposal,
  WizardSeason,
} from '../workspace-foundation/configuration-wizard/types.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import { scopedConfiguration } from '../workspace-foundation/settings-editor.ts';
import { migrateSeasonPolicy } from './season-policy-migration.ts';
import { seasonInputSchema, seasonSchema } from './season-repository.ts';
import type { createSeasonProvider } from './seasons.ts';

/** Ledger-owned bridge: foundation never reads competition collections or owns season writes. */
export function createAdminConfiguration(
  db: Db,
  contexts: ReturnType<typeof createWorkspaceContextProvider>,
  configuration: ReturnType<typeof createConfigurationProvider>,
  seasons: ReturnType<typeof createSeasonProvider>,
  admins?: AdminSettingsProvider,
) {
  const repository = seasons.repository;
  const scope = (c: WorkspaceContext) => ({ teamId: c.teamId, regionId: c.regionId });
  const hasEntries = async (c: WorkspaceContext, session?: ClientSession) =>
    !!(await db.collection('entries').findOne(scope(c), { session, projection: { _id: 1 } }));
  configuration.registerHistoryCheck(hasEntries);
  return {
    isReady: async (context: WorkspaceContext) =>
      (await configuration.getSetupStatus(context)).ready,
    prepare: configuration.prepareConfiguration,
    prepareAdmins: admins?.prepareSelection,
    async load(context: WorkspaceContext, regionEditor = false) {
      await contexts.requireAdmin(context);
      const current = await configuration.rawConfiguration(context).catch((error) => {
        if (
          regionEditor &&
          error instanceof Error &&
          /^(F3_|REGIONAL_|REGION_)/.test(error.message)
        )
          return undefined;
        throw error;
      });
      let catalog = await seasons.listSeasons(context);
      if (current)
        catalog = await contexts.withAdminCommit(context, async (session) => {
          const result = [];
          for (const season of await repository.list(context.teamId, context.regionId, session))
            result.push(
              await migrateSeasonPolicy(
                db,
                context,
                season,
                current,
                session,
                configuration.readScoringPolicy,
                !!current.scoringUpdate,
              ),
            );
          return result;
        });
      return {
        configuration:
          current ??
          (regionEditor ? await configuration.configurationForRegionEditor(context) : undefined),
        ...(admins ? { admins: await admins.load(context) } : {}),
        seasons: catalog.map(
          (s) =>
            ({
              id: s.seasonId,
              selector: s.selector,
              label: s.label,
              startDate: s.startDate,
              endDate: s.endDate,
              ...(s.completionThreshold !== undefined
                ? { completionThreshold: s.completionThreshold }
                : {}),
              version: s.version,
              locked: s.locked,
              scoringBands: s.scoring?.applied.bands,
            }) satisfies WizardSeason,
        ),
        scoringReadOnly: await hasEntries(context),
      };
    },
    async save(context: WorkspaceContext, proposal: AdminProposal, session: ClientSession) {
      await contexts.requireAdmin(context, session);
      // Configuration's document is also the entry-write fence, so a concurrent first entry
      // cannot slip between the history check and a scoring/timezone change.
      const current = await configuration.rawConfiguration(context, session);
      if (
        !proposal.group &&
        current &&
        (await configuration.getSetupStatus(context, session)).ready
      )
        throw new Error('INITIAL_SETUP_ALREADY_CONFIRMED');
      if (proposal.group && !current) throw new Error('SETUP_REQUIRED');
      if (proposal.group && current?.revision !== proposal.expectedRevision)
        throw new Error('CONFIGURATION_REVISION_CONFLICT');
      if (!proposal.group || !['seasons', 'scoring'].includes(proposal.group))
        await configuration.persistConfiguration(
          context,
          proposal.group && current
            ? scopedConfiguration(proposal.group, current, proposal.configuration)
            : proposal.configuration,
          proposal.expectedRevision || undefined,
          session,
        );
      const timezoneChange =
        proposal.group === 'region' && current?.timezone !== proposal.configuration.timezone;
      if (proposal.group && !['seasons', 'scoring'].includes(proposal.group) && !timezoneChange)
        return;
      await repository.fenceCatalog(context.teamId, context.regionId, session);
      const before = await repository.list(context.teamId, context.regionId, session);
      const committedConfiguration = await configuration.rawConfiguration(context, session);
      if (!committedConfiguration) throw new Error('SETUP_REQUIRED');
      if (current)
        for (const [index, season] of before.entries())
          before[index] = await migrateSeasonPolicy(
            db,
            context,
            season,
            committedConfiguration,
            session,
            configuration.readScoringPolicy,
          );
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
      const scopedSeasons = timezoneChange
        ? before.map((old) => ({
            id: old.seasonId,
            ...old,
            scoringBands: old.scoring?.applied.bands,
          }))
        : proposal.group === 'seasons' && proposal.selectedSeasonId
          ? [
              ...before
                .filter((old) => old.seasonId !== proposal.selectedSeasonId)
                .map((old) => ({
                  id: old.seasonId,
                  ...old,
                  scoringBands: old.scoring?.applied.bands,
                })),
              ...proposal.seasons.filter((season) => season.id === proposal.selectedSeasonId),
            ]
          : proposal.seasons;
      const inputs = scopedSeasons.map((s) => ({
        ...s,
        ...seasonInputSchema.parse({ ...s, timezone: proposal.configuration.timezone }),
      }));
      for (const [i, s] of inputs.entries())
        for (const other of inputs.slice(i + 1))
          if (s.startDate <= other.endDate && s.endDate >= other.startDate)
            throw new Error('SEASON_OVERLAP');
      for (const old of before) {
        if (
          old.pendingScoringOperationId &&
          (!proposal.selectedSeasonId || proposal.selectedSeasonId === old.seasonId)
        )
          throw new Error('SCORING_UPDATE_IN_PROGRESS');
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
        if (
          old?.scoring &&
          input.scoringBands &&
          JSON.stringify(input.scoringBands) !== JSON.stringify(old.scoring.applied.bands)
        )
          throw new Error('SCORING_PREVIEW_REQUIRED');
        if (old && old.selector !== input.selector) throw new Error('SEASON_IDENTITY_CONFLICT');
        const completionThreshold =
          input.completionThreshold ?? old?.completionThreshold ?? defaultChallengeThreshold;
        if (
          old &&
          (old.completionThreshold ?? defaultChallengeThreshold) === completionThreshold &&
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
        const initialPolicy =
          old?.scoring?.applied ??
          (await configuration.snapshotSeasonPolicy(
            context,
            input.scoringBands ?? committedConfiguration.scoringBands,
            session,
          ));
        const next = seasonSchema.parse({
          ...(old ?? {}),
          ...input,
          completionThreshold,
          scoring: old?.scoring ?? {
            schemaVersion: 1,
            applied: initialPolicy,
            desired: initialPolicy,
          },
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
      if (!proposal.group && proposal.admins && admins)
        await admins.persistSelection(
          context,
          context.regionId,
          proposal.admins.adminUserIds,
          proposal.admins.expectedRevision,
          session,
        );
    },
  };
}
