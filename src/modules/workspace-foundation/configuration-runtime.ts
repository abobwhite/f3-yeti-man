import type { App } from '@slack/bolt';
import type { Block, ModalView } from '@slack/types';
import type { Db } from 'mongodb';
import type { createConfigurationProvider } from './configuration.ts';
import type { ConfigurationDraft } from './configuration-wizard/repository.ts';
import { createWizardRepository } from './configuration-wizard/repository.ts';
import { createWizardService } from './configuration-wizard/service.ts';
import type { AdminBackend } from './configuration-wizard/types.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from './context.ts';
import type { HandlerResult } from './dispatcher.ts';
import { defaultDownrangeChannel } from './downrange-channel.ts';
import type { F3Directory } from './f3-nation/directory.ts';
import type { HomeResult } from './home-results.ts';
import type { createOperationRepository, Operation } from './operations.ts';
import type { RegionConnections } from './region-connections.ts';
import { registerSetupHandlers } from './setup-handlers.ts';
import { type AdminHomeStatus, setupHome } from './setup-home.ts';
import type { createTenantSlackClients } from './tenant-slack.ts';
export function registerConfigurationRuntime(options: {
  app: App;
  appId: string;
  db: Db;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  configuration: ReturnType<typeof createConfigurationProvider>;
  backend: AdminBackend;
  tenantSlack: ReturnType<typeof createTenantSlackClients>;
  operations: ReturnType<typeof createOperationRepository>;
  directory: F3Directory;
  regionConnections?: Pick<RegionConnections, 'status' | 'save' | 'regionDetails'>;
  startBackfill?: Parameters<typeof createWizardService>[0]['startBackfill'];
  publishHome?(context: WorkspaceContext): Promise<void>;
  homeResult?(context: WorkspaceContext): Promise<HomeResult | undefined>;
  publishOutcome?(
    context: WorkspaceContext,
    notice: string,
    action?: { id: string; startedAt: Date },
  ): Promise<void>;
  recoverScoring?(
    context: WorkspaceContext,
    draft: ConfigurationDraft,
    viewId: string,
  ): Promise<ModalView | undefined>;
  previewScoring?(
    context: WorkspaceContext,
    draft: ConfigurationDraft,
    viewId: string,
  ): Promise<ModalView>;
  adminStatus?(context: WorkspaceContext): Promise<AdminHomeStatus>;
  adminPanels?: (context: WorkspaceContext) => Promise<Block[]>;
}) {
  const { app, contexts, configuration, tenantSlack } = options;
  const drafts = createWizardRepository(options.db);
  const wizard = createWizardService({
    drafts,
    contexts,
    backend: options.backend,
    suggested: configuration.getSuggestedSetup,
    enqueue: options.operations.enqueue,
    directory: options.directory,
    regionConnections: options.regionConnections,
    startBackfill: options.startBackfill,
    downrangeDefault: async (context, aoChannelIds) =>
      defaultDownrangeChannel(
        context,
        await tenantSlack.channels(context),
        contexts.assertActive,
        aoChannelIds,
      ),
  });
  registerSetupHandlers({ ...options, wizard });
  return async (job: Operation): Promise<HandlerResult> => {
    try {
      const record = await drafts.forOperation(job);
      const context = await contexts.resolveWorkspaceContext({
        teamId: job.teamId,
        actorUserId: record.actorUserId,
        appId: options.appId,
      });
      if (context.regionId !== job.regionId) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      const draft = await wizard.commit(
        context,
        record._id,
        job.operationKey,
        await tenantSlack.channels(context),
      );
      // Slack refreshes happen after commit and cannot roll back saved configuration.
      try {
        if (options.publishOutcome) {
          const scope = draft.group
            ? {
                region: 'Region',
                aos: 'AOs',
                seasons: 'Seasons',
                scoring: 'Temperature ranges & points',
                integrations: 'Integrations',
              }[draft.group]
            : 'Initial configuration';
          await options.publishOutcome(
            context,
            draft.status === 'saved'
              ? draft.backfillSeasonId
                ? `${scope} saved. Your season import will run in the background. Yeti Man will DM you when it finishes or needs attention.`
                : `${scope} saved.`
              : `${scope} was not saved. ${draft.error ?? 'Reopen the affected settings section to retry.'}`,
            {
              id: draft.operationKey ?? draft._id,
              startedAt: draft.actionStartedAt ?? new Date(0),
            },
          );
          return {
            status: draft.status === 'saved' ? 'succeeded' : 'failed',
            resultCode:
              draft.status === 'saved' ? 'CONFIGURATION_SAVED' : 'CONFIGURATION_REQUIRES_REVIEW',
            resultRef: draft._id,
          };
        }
        const token = await tenantSlack.token(context.teamId);
        const client = app.client;
        await client.views.publish({
          token,
          user_id: context.actorUserId,
          view: setupHome(
            await configuration.getSetupStatus(context),
            true,
            draft.status === 'saved' ? 'Configuration saved.' : draft.error,
            draft.status === 'editing' ? draft._id : undefined,
            await options.adminPanels?.(context),
            undefined,
            await options.adminStatus?.(context),
          ),
        });
      } catch {
        app.logger.info('Configuration saved state is available on the app Home tab.');
      }
      return {
        status: draft.status === 'saved' ? 'succeeded' : 'failed',
        resultCode:
          draft.status === 'saved' ? 'CONFIGURATION_SAVED' : 'CONFIGURATION_REQUIRES_REVIEW',
        resultRef: draft._id,
      };
    } catch {
      return { status: 'pending', resultCode: 'CONFIGURATION_RETRY', retryAfterMs: 1000 };
    }
  };
}
