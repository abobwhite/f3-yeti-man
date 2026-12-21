import type { ClientSession } from 'mongodb';
import { regionLocalDate } from '../../../shared/season-selector.ts';
import type { ChannelClient } from '../channels.ts';
import { type SetupInput, validateSetup } from '../configuration.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from '../context.ts';
import type { F3Catalog, F3Directory } from '../f3-nation/directory.ts';
import type { createOperationRepository } from '../operations.ts';
import { submittedRegionKey } from '../region-connection-view.ts';
import type { RegionConnections } from '../region-connections.ts';
import { currentSettingsSummary, refreshSettingsEditor } from '../settings-editor.ts';
import { wizardError } from './errors.ts';
import { linkWizardRegion } from './f3-region.ts';
import { applyWizardAction, initialWizard, mergeWizardValues, wizardProposal } from './model.ts';
import type { ConfigurationDraft, WizardRepository } from './repository.ts';
import type { AdminBackend, SettingsGroup } from './types.ts';

type BackfillStart = (
  context: WorkspaceContext,
  selection: {
    id: string;
    label: string;
    startDate: string;
    endDate: string;
    timezone: string;
    cutoff: Date;
  },
  session: ClientSession,
) => Promise<void>;

type Contexts = Pick<
  ReturnType<typeof createWorkspaceContextProvider>,
  'requireAdmin' | 'withAdminCommit'
>;
export function createWizardService(options: {
  drafts: WizardRepository;
  contexts: Contexts;
  backend: AdminBackend;
  suggested: () => SetupInput;
  enqueue: ReturnType<typeof createOperationRepository>['enqueue'];
  now?: () => Date;
  directory: F3Directory;
  regionConnections?: Pick<RegionConnections, 'status' | 'save' | 'regionDetails'>;
  startBackfill?: BackfillStart;
  downrangeDefault?(
    context: WorkspaceContext,
    aoChannelIds: readonly string[],
  ): Promise<string | null>;
}) {
  const { drafts, contexts, backend } = options,
    now = options.now ?? (() => new Date());
  async function get(c: WorkspaceContext, id: string, session?: ClientSession) {
    await contexts.requireAdmin(c, session);
    const d = await drafts.get(c, id, session);
    if (
      !session &&
      d.mode === 'initial-setup' &&
      d.status === 'editing' &&
      (await backend.isReady?.(c))
    )
      throw new Error('INITIAL_SETUP_ALREADY_CONFIRMED');
    if (!d.admins && d.mode === 'initial-setup' && !session) {
      const admins = (await backend.load(c, true)).admins;
      if (admins)
        return {
          ...d,
          admins: { adminUserIds: admins.adminUserIds, expectedRevision: admins.adminRevision },
        };
    }
    return d;
  }
  function editing(d: ConfigurationDraft, version: number) {
    if (d.status !== 'editing' || d.version !== version) throw new Error('DRAFT_VERSION_CONFLICT');
    if (d.expiresAt <= now()) throw new Error('DRAFT_EXPIRED');
  }
  async function suggestDownrange(c: WorkspaceContext, draft: ReturnType<typeof initialWizard>) {
    if (draft.content.downrangeChannelId === undefined && options.downrangeDefault)
      draft.content.downrangeChannelId =
        (await options.downrangeDefault(
          c,
          draft.content.aos.map((ao) => ao.channelId),
        )) ?? '';
  }
  return {
    get,
    async regionSuggestions(
      c: WorkspaceContext,
      id: string,
      version: number,
      viewId: string,
      term: string,
    ) {
      const d = await get(c, id);
      editing(d, version);
      if (!options.directory || d.route.step !== 'region' || d.viewId !== viewId)
        throw new Error('DRAFT_VIEW_CONFLICT');
      return options.directory.searchRegions(term);
    },
    async latest(c: WorkspaceContext) {
      await contexts.requireAdmin(c);
      const last = await drafts.latest(c);
      if (!last) return undefined;
      if (last.status === 'editing' && last.expiresAt <= now()) return undefined;
      if (
        last.status === 'queued' &&
        ['failed', 'uncertain', 'succeeded', 'missing'].includes(
          await drafts.operationState(c, last),
        )
      ) {
        const current = await get(c, last._id);
        if (current.status !== 'queued' || current.operationKey !== last.operationKey)
          return current;
        try {
          return await drafts.replace(c, current, {
            ...current,
            status: 'editing',
            version: current.version + 1,
            error:
              'The previous save did not complete. Your draft was kept. Review it and confirm again.',
            expiresAt: new Date(now().getTime() + 60 * 60_000),
          });
        } catch {
          return get(c, last._id);
        }
      }
      return last;
    },
    async open(c: WorkspaceContext, group?: SettingsGroup, seasonId?: string) {
      await contexts.requireAdmin(c);
      const regionEditor = group === 'region' || !group;
      const snapshot = await backend.load(c, regionEditor);
      const ready = await backend.isReady?.(c);
      if (!group && ready) throw new Error('INITIAL_SETUP_ALREADY_CONFIRMED');
      if (group && (!snapshot.configuration || (group !== 'region' && ready === false)))
        throw new Error('SETUP_REQUIRED');
      const initial = initialWizard(snapshot, options.suggested(), now());
      if (regionEditor && options.regionConnections) {
        const linked = await options.regionConnections.status(c);
        initial.regionConnection = {
          connected: linked?.connected ?? false,
          version: linked?.version ?? 0,
        };
        if (linked || snapshot.configuration) {
          initial.regionLocked = true;
          if (linked && !snapshot.configuration) {
            const id = linked.f3NationRegionId;
            initial.content.f3NationRegionId = id;
            initial.content.regionName = `Region #${id}`;
            if (linked.connected) {
              try {
                initial.content.regionName = (
                  await options.regionConnections.regionDetails(c, id)
                ).name;
              } catch (error) {
                // Keep key replacement available when the previous credential cannot read the region.
                if (
                  !(error instanceof Error) ||
                  !/^(F3_API_|REGIONAL_|REGION_)/.test(error.message)
                )
                  throw error;
              }
            }
          }
        }
      }

      if (group) {
        initial.mode = 'standalone';
        initial.group = group;
        initial.route = { step: group, page: 0 };
        initial.scoringReadOnly = false;
        if (seasonId || group === 'scoring') {
          const selected =
            initial.content.seasons.find((s) => s.id === seasonId) ??
            (!seasonId ? initial.content.seasons[0] : undefined);
          if (!selected) throw new Error('SEASON_NOT_FOUND');
          initial.selectedSeasonId = selected.id;
          initial.scoringReadOnly = selected.locked;
          initial.content.bands = (selected.scoringBands ?? options.suggested().scoringBands).map(
            (b) => ({
              id: crypto.randomUUID(),
              minF: String(b.minF),
              maxF: String(b.maxF),
              points: String(b.points),
            }),
          );
          if (group === 'seasons')
            initial.route = { step: 'season-editor', id: selected.id, page: 0 };
        }
      }
      if (
        group &&
        !initial.scoringReadOnly &&
        !(group === 'seasons' && !seasonId) &&
        drafts.editingDraft
      ) {
        const retained = await drafts.editingDraft(c, group, initial.selectedSeasonId, now());
        if (retained) return retained;
      }
      if (initial.selectedSeasonId && !initial.scoringReadOnly && drafts.scoringDraft) {
        const retained = await drafts.scoringDraft(c, initial.selectedSeasonId, now());
        if (retained) return retained;
      }
      if (!group || group === 'integrations') await suggestDownrange(c, initial);
      return drafts.create(c, initial, new Date(now().getTime() + 60 * 60_000));
    },
    async change(
      c: WorkspaceContext,
      id: string,
      version: number,
      values: unknown,
      action: string,
      value?: string,
      submittingViewId?: string,
    ) {
      const d = await get(c, id);
      editing(d, version);
      if (action === 'refresh_settings') {
        if (d.mode !== 'standalone') throw new Error('WRONG_STEP');
        const snapshot = initialWizard(
          await backend.load(c, d.group === 'region'),
          options.suggested(),
          now(),
        );
        if (d.group === 'region' && options.regionConnections) {
          const linked = await options.regionConnections.status(c);
          snapshot.regionConnection = {
            connected: linked?.connected ?? false,
            version: linked?.version ?? 0,
          };
          snapshot.regionLocked = !!snapshot.content.f3NationRegionId;
        }
        const current = snapshot.content.seasons.find((s) => s.id === d.selectedSeasonId);
        if (current?.locked) throw new Error('SEASON_LOCKED');
        return drafts.replace(c, d, {
          ...d,
          ...refreshSettingsEditor(snapshot, mergeWizardValues(d, values)),
          version: d.version + 1,
          error: `Current saved values: ${currentSettingsSummary(snapshot, d)}\nYour proposed inputs are retained below. Review them before Save or Preview.`,
        });
      }
      let merged = mergeWizardValues(d, values);
      if (d.route.step === 'region' && action === 'next') {
        if (!merged.content.f3NationRegionId) throw new Error('F3_REGION_REQUIRED');
        if (d.regionLocked && d.content.f3NationRegionId !== merged.content.f3NationRegionId)
          throw Error('REGION_RELINK_FORBIDDEN');
        if (
          d.content.f3NationRegionId &&
          d.expectedRevision &&
          d.content.f3NationRegionId !== merged.content.f3NationRegionId
        )
          throw new Error('F3_REGION_HISTORY_READ_ONLY');
        const regionId = merged.content.f3NationRegionId;
        let catalog: F3Catalog | undefined;
        if (options.regionConnections) {
          if (!submittingViewId || d.viewId !== submittingViewId)
            throw Error('DRAFT_VIEW_CONFLICT');
          const key = submittedRegionKey(values);
          let connection = d.regionConnection;
          if (!connection) {
            const current = await options.regionConnections.status(c);
            if (!current?.connected || current.f3NationRegionId !== regionId)
              throw Error('DRAFT_VERSION_CONFLICT');
            connection = { connected: true, version: current.version };
          }
          if (key) {
            const saved = await options.regionConnections.save(
              c,
              regionId,
              key,
              connection.version,
              `wizard:${id}:${version}`,
              true,
            );
            catalog = saved.catalog;
            connection = { connected: true, version: saved.version };
          } else if (!connection.connected) {
            throw Error('REGIONAL_CONNECTION_REQUIRED');
          }
          merged.regionConnection = connection;
          merged.regionLocked = true;
        }
        merged = linkWizardRegion(merged, catalog ?? (await options.directory.region(regionId, c)));
      }
      const next = applyWizardAction(merged, action, value);
      return drafts.replace(c, d, {
        ...d,
        ...next,
        version: d.version + 1,
        error: undefined,
        expiresAt: new Date(now().getTime() + 60 * 60_000),
      });
    },
    async retain(c: WorkspaceContext, id: string, version: number, values: unknown) {
      const d = await get(c, id);
      editing(d, version);
      if (d.mode === 'view-only' || d.scoringReadOnly) throw new Error('SEASON_LOCKED');
      const merged = mergeWizardValues(d, values);
      validateSetup(wizardProposal(merged).configuration);
      return drafts.replace(c, d, { ...d, ...merged, version: d.version + 1 });
    },
    async attach(c: WorkspaceContext, id: string, viewId: string) {
      const d = await get(c, id);
      editing(d, d.version);
      return drafts.replace(c, d, {
        ...d,
        viewId,
        version: d.version + 1,
        expiresAt: new Date(now().getTime() + 60 * 60_000),
      });
    },
    async cancel(c: WorkspaceContext, id: string, version: number, viewId: string) {
      const d = await get(c, id);
      if (d.status === 'editing' && d.version === version && d.viewId === viewId)
        await drafts.replace(c, d, { ...d, version: d.version + 1, status: 'cancelled' });
    },
    async queue(
      c: WorkspaceContext,
      id: string,
      version: number,
      viewId: string,
      values?: { backfill_season?: { value?: { selected_option?: { value: string } | null } } },
    ) {
      const preparedDraft = await get(c, id);
      return contexts.withAdminCommit(c, async (session) => {
        let d = await get(c, id, session);
        if (!d.admins && preparedDraft.admins) d = { ...d, admins: preparedDraft.admins };
        if (d.viewId !== viewId) throw new Error('DRAFT_VIEW_CONFLICT');
        if (d.status === 'queued' && d.version === version + 1) return d;
        editing(d, version);
        if (d.mode === 'view-only' || (d.mode === 'standalone' && d.group === 'scoring'))
          throw new Error('SCORING_PREVIEW_REQUIRED');
        if (d.route.step !== 'review') throw new Error('REVIEW_REQUIRED');
        if (d.mode === 'initial-setup' && d.admins && !d.adminsReviewed)
          return drafts.replace(
            c,
            d,
            { ...d, route: { step: 'administrators', page: 0 }, version: d.version + 1 },
            session,
          );
        if (!d.content.f3NationRegionId) throw new Error('F3_REGION_REQUIRED');
        validateSetup(wizardProposal(d).configuration);
        const cutoff = now();
        const backfillSeasonId =
          d.mode === 'initial-setup' && options.startBackfill
            ? values?.backfill_season?.value?.selected_option?.value
            : undefined;
        if (
          backfillSeasonId &&
          !d.content.seasons.some(
            (season) =>
              season.id === backfillSeasonId &&
              !season.locked &&
              season.startDate <= regionLocalDate(cutoff, d.content.timezone),
          )
        )
          throw new Error('BACKFILL_INVALID_SEASON');
        const operationKey = `configuration:${id}:${version}`;
        const next = await drafts.replace(
          c,
          d,
          {
            ...d,
            actionStartedAt: cutoff,
            backfillSeasonId,
            status: 'queued',
            version: d.version + 1,
            operationKey,
            viewId,
          },
          session,
        );
        await options.enqueue(
          c,
          { operationKey, type: 'configuration-save', payloadRef: id },
          session,
        );
        return next;
      });
    },
    async commit(c: WorkspaceContext, id: string, operationKey: string, client: ChannelClient) {
      const d = await get(c, id);
      if (d.operationKey !== operationKey) throw new Error('STALE_CONFIGURATION_OPERATION');
      if (d.status === 'saved') return d;
      if (d.status !== 'queued') return d;
      try {
        if (d.mode === 'initial-setup' && d.admins && !d.adminsReviewed)
          return drafts.replace(c, d, {
            ...d,
            status: 'editing',
            route: { step: 'administrators', page: 0 },
            version: d.version + 1,
            error: 'Review Administrators before confirming this older setup draft.',
          });
        const proposal = wizardProposal(d);
        const prepared = await backend.prepare(c, proposal.configuration, client);
        if (!proposal.group && proposal.admins && backend.prepareAdmins)
          proposal.admins.adminUserIds = await backend.prepareAdmins(
            c,
            proposal.admins.adminUserIds,
            client,
          );
        return await contexts.withAdminCommit(c, async (session) => {
          const current = await get(c, id, session);
          if (current.status === 'saved' && current.operationKey === operationKey) return current;
          if (current.status !== 'queued' || current.operationKey !== operationKey)
            throw new Error('STALE_CONFIGURATION_OPERATION');
          await backend.save(c, { ...proposal, configuration: prepared }, session);
          if (
            current.mode === 'initial-setup' &&
            current.backfillSeasonId &&
            options.startBackfill
          ) {
            const season = current.content.seasons.find(
              (season) => season.id === current.backfillSeasonId,
            );
            if (!season || !current.actionStartedAt) throw new Error('BACKFILL_INVALID_SEASON');
            await options.startBackfill(
              c,
              {
                id: season.id,
                label: season.label,
                startDate: season.startDate,
                endDate: season.endDate,
                timezone: prepared.timezone,
                cutoff: current.actionStartedAt,
              },
              session,
            );
          }
          return drafts.replace(
            c,
            current,
            { ...current, status: 'saved', version: current.version + 1, error: undefined },
            session,
          );
        });
      } catch (error) {
        const message =
          wizardError(error) ??
          'The save could not complete. Your draft was kept. Check app access or the connection, then Continue draft and confirm again.';
        const current = await get(c, id);
        if (current.status !== 'queued' || current.operationKey !== operationKey) return current;
        return drafts.replace(c, current, {
          ...current,
          status: 'editing',
          version: current.version + 1,
          error: message,
          expiresAt: new Date(now().getTime() + 60 * 60_000),
        });
      }
    },
  };
}
export type WizardService = ReturnType<typeof createWizardService>;
