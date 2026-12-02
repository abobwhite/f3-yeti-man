import type { ClientSession } from 'mongodb';
import type { ChannelClient } from '../channels.ts';
import { type SetupInput, validateSetup } from '../configuration.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from '../context.ts';
import type { F3Directory } from '../f3-nation/directory.ts';
import type { createOperationRepository } from '../operations.ts';
import { wizardError } from './errors.ts';
import { linkWizardRegion } from './f3-region.ts';
import { applyWizardAction, initialWizard, mergeWizardValues, wizardProposal } from './model.ts';
import type { ConfigurationDraft, WizardRepository } from './repository.ts';
import type { AdminBackend } from './types.ts';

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
  directory?: F3Directory;
}) {
  const { drafts, contexts, backend } = options,
    now = options.now ?? (() => new Date());
  async function get(c: WorkspaceContext, id: string, session?: ClientSession) {
    await contexts.requireAdmin(c, session);
    return drafts.get(c, id, session);
  }
  function editing(d: ConfigurationDraft, version: number) {
    if (d.status !== 'editing' || d.version !== version) throw new Error('DRAFT_VERSION_CONFLICT');
    if (d.expiresAt <= now()) throw new Error('DRAFT_EXPIRED');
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
    async open(c: WorkspaceContext) {
      await contexts.requireAdmin(c);
      const snapshot = await backend.load(c);
      return drafts.create(
        c,
        {
          ...initialWizard(snapshot, options.suggested(), now()),
          ...(options.directory
            ? {
                f3DirectoryAvailable: true,
                f3DirectoryEnabled:
                  !snapshot.configuration || !!snapshot.configuration.f3NationRegionId,
              }
            : {}),
        },
        new Date(now().getTime() + 60 * 60_000),
      );
    },
    async change(
      c: WorkspaceContext,
      id: string,
      version: number,
      values: unknown,
      action: string,
      value?: string,
    ) {
      const d = await get(c, id);
      editing(d, version);
      let merged = mergeWizardValues(d, values);
      if (
        options.directory &&
        d.f3DirectoryEnabled &&
        d.route.step === 'region' &&
        action === 'next'
      ) {
        if (!merged.content.f3NationRegionId) throw new Error('F3_REGION_REQUIRED');
        if (
          d.content.f3NationRegionId &&
          d.expectedRevision &&
          d.content.f3NationRegionId !== merged.content.f3NationRegionId
        )
          throw new Error('F3_REGION_HISTORY_READ_ONLY');
        merged = linkWizardRegion(
          merged,
          await options.directory.region(merged.content.f3NationRegionId),
        );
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
    async queue(c: WorkspaceContext, id: string, version: number, viewId: string) {
      return contexts.withAdminCommit(c, async (session) => {
        const d = await get(c, id, session);
        if (d.viewId !== viewId) throw new Error('DRAFT_VIEW_CONFLICT');
        if (d.status === 'queued' && d.version === version + 1) return d;
        editing(d, version);
        if (d.route.step !== 'review') throw new Error('REVIEW_REQUIRED');
        validateSetup(wizardProposal(d).configuration);
        const operationKey = `configuration:${id}:${version}`;
        const next = await drafts.replace(
          c,
          d,
          { ...d, status: 'queued', version: d.version + 1, operationKey, viewId },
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
        const proposal = wizardProposal(d);
        const prepared = await backend.prepare(c, proposal.configuration, client);
        return await contexts.withAdminCommit(c, async (session) => {
          const current = await get(c, id, session);
          if (current.status === 'saved' && current.operationKey === operationKey) return current;
          if (current.status !== 'queued' || current.operationKey !== operationKey)
            throw new Error('STALE_CONFIGURATION_OPERATION');
          await backend.save(c, { ...proposal, configuration: prepared }, session);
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
