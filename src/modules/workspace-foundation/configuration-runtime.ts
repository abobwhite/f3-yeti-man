import type { App } from '@slack/bolt';
import type { Block } from '@slack/types';
import type { Db } from 'mongodb';
import type { createConfigurationProvider } from './configuration.ts';
import { createWizardRepository } from './configuration-wizard/repository.ts';
import { createWizardService } from './configuration-wizard/service.ts';
import type { AdminBackend } from './configuration-wizard/types.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from './context.ts';
import type { HandlerResult } from './dispatcher.ts';
import type { F3Directory } from './f3-nation/directory.ts';
import type { createOperationRepository, Operation } from './operations.ts';
import { registerSetupHandlers } from './setup-handlers.ts';
import { setupHome } from './setup-home.ts';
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
  directory?: F3Directory;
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
