import { App, ExpressReceiver } from '@slack/bolt';
import { defaultCallbackFailure } from '@slack/oauth';
import { WebClient } from '@slack/web-api';
import { config } from 'dotenv';
import { Router } from 'express';
import { z } from 'zod';
import { createDevConfigurationSeed, loadDevSeed } from './dev/configuration-seed.ts';
import { registerAdminBrowser } from './modules/entry-capture/admin-browser.ts';
import { createBrowserState } from './modules/entry-capture/browser-state.ts';
import { browserHomeBlocks } from './modules/entry-capture/browser-view.ts';
import { createDraftRepository, provisionDraftIndexes } from './modules/entry-capture/drafts.ts';
import { createManualCapture } from './modules/entry-capture/manual-command.ts';
import { registerManualCapture } from './modules/entry-capture/manual-runtime.ts';
import {
  createMessageViews,
  provisionMessageViewIndexes,
} from './modules/entry-capture/message-views.ts';
import { createNationCapture } from './modules/entry-capture/nation-capture.ts';
import {
  createNationEditRepository,
  provisionNationEditIndexes,
} from './modules/entry-capture/nation-edit-repository.ts';
import { registerNationEditRuntime } from './modules/entry-capture/nation-edit-runtime.ts';
import { createNationEdits } from './modules/entry-capture/nation-edits.ts';
import {
  createPrivateReceiptDelivery,
  createPrivateReceiptRepository,
} from './modules/entry-capture/private-receipts.ts';
import {
  createSourceResults,
  provisionSourceResultIndexes,
} from './modules/entry-capture/source-results.ts';
import { startSummaryWorker } from './modules/entry-capture/summary-delivery.ts';
import { createSummaryRuntime } from './modules/entry-capture/summary-runtime.ts';
import { createAdminConfiguration } from './modules/entry-ledger/admin-configuration.ts';
import { createAdminEntries } from './modules/entry-ledger/admin-entries.ts';
import { matchesAdminQuery } from './modules/entry-ledger/admin-entry-rules.ts';
import { createEntryProvider } from './modules/entry-ledger/entries.ts';
import { provisionEntryIndexes } from './modules/entry-ledger/indexes.ts';
import { createNationEntryProvider } from './modules/entry-ledger/nation-entries.ts';
import { createGenerationPublication } from './modules/entry-ledger/publish-generation.ts';
import { createLedgerReportReads } from './modules/entry-ledger/report-reads.ts';
import { provisionScoreGenerationIndexes } from './modules/entry-ledger/score-generations.ts';
import {
  createScoringActivationJobs,
  provisionScoringActivationJobIndexes,
} from './modules/entry-ledger/scoring-activation-jobs.ts';
import {
  registerScoringHomeRuntime,
  seasonScoringPreviewView,
  seasonScoringProgressView,
} from './modules/entry-ledger/scoring-home.ts';
import { createScoringPreviewProvider } from './modules/entry-ledger/scoring-preview.ts';
import {
  createScoringPreviewJobs,
  provisionScoringPreviewJobIndexes,
} from './modules/entry-ledger/scoring-preview-jobs.ts';
import { provisionScoringPreviewIndexes } from './modules/entry-ledger/scoring-preview-repository.ts';
import { createScoringRecalculations } from './modules/entry-ledger/scoring-recalculations.ts';
import {
  registerSeasonHomeRuntime,
  seasonAdminHomeBlocks,
} from './modules/entry-ledger/season-home.ts';
import { migrateSeasonPolicy } from './modules/entry-ledger/season-policy-migration.ts';
import { provisionSeasonIndexes } from './modules/entry-ledger/season-repository.ts';
import {
  createSeasonProvider,
  registerSeasonAdminPanel,
  type SeasonAdminPanel,
} from './modules/entry-ledger/seasons.ts';
import {
  createAutomaticIngestion,
  type IngestionSlack,
} from './modules/f3-ingestion/automatic-capture.ts';
import { createSourceInbox, provisionIngestionIndexes } from './modules/f3-ingestion/inbox.ts';
import { createManualLinkRefresh } from './modules/f3-ingestion/manual-link-refresh.ts';
import { createManualNationWorkouts } from './modules/f3-ingestion/manual-workouts.ts';
import {
  createSeasonBackfill,
  provisionSeasonBackfillIndexes,
} from './modules/f3-ingestion/season-backfill.ts';
import { registerSeasonBackfillRuntime } from './modules/f3-ingestion/season-backfill-runtime.ts';
import { createAutomationDrafts } from './modules/reporting/automation-drafts.ts';
import { createAutomationEngine } from './modules/reporting/automation-engine.ts';
import { registerAutomationRuntime } from './modules/reporting/automation-runtime.ts';
import {
  createAutomationStore,
  provisionAutomationIndexes,
} from './modules/reporting/automation-store.ts';
import { automationHomeBlocks } from './modules/reporting/automation-views.ts';
import { createReportLabels, createSlackReportLabelLookup } from './modules/reporting/labels.ts';
import {
  createCompetitionReports,
  provisionCompetitionReportIndexes,
} from './modules/reporting/reports.ts';
import { registerReportRuntime } from './modules/reporting/runtime.ts';
import { createReportSharing } from './modules/reporting/share.ts';
import { createReportSnapshots, provisionReportIndexes } from './modules/reporting/snapshots.ts';
import {
  adminSettingsHomeBlocks,
  registerAdminSettingsRuntime,
} from './modules/workspace-foundation/admin-home.ts';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from './modules/workspace-foundation/admin-settings.ts';
import { createAutomaticReplyDispatcher } from './modules/workspace-foundation/automatic-replies.ts';
import {
  requirePublicLocalChannel,
  requirePublicLocalDestination,
} from './modules/workspace-foundation/channels.ts';
import {
  createConfigurationProvider,
  provisionConfigurationIndexes,
} from './modules/workspace-foundation/configuration.ts';
import { registerConfigurationRuntime } from './modules/workspace-foundation/configuration-runtime.ts';
import { wizardProposal } from './modules/workspace-foundation/configuration-wizard/model.ts';
import { createWizardRepository } from './modules/workspace-foundation/configuration-wizard/repository.ts';
import { wizardView } from './modules/workspace-foundation/configuration-wizard/views.ts';
import type { WorkspaceContext } from './modules/workspace-foundation/context.ts';
import {
  createWorkspaceContextProvider,
  isAutomationContext,
} from './modules/workspace-foundation/context.ts';
import {
  connectDatabase,
  databaseMode,
  requireProductionDatabase,
} from './modules/workspace-foundation/database.ts';
import {
  createOperationDispatcher,
  type HandlerResult,
} from './modules/workspace-foundation/dispatcher.ts';
import type { F3NationClient } from './modules/workspace-foundation/f3-nation/client.ts';
import { createF3NationClient } from './modules/workspace-foundation/f3-nation/client.ts';
import type { F3Directory } from './modules/workspace-foundation/f3-nation/directory.ts';
import { createF3Directory } from './modules/workspace-foundation/f3-nation/directory.ts';
import { resolveNationWeatherActor } from './modules/workspace-foundation/f3-nation/weather-permission.ts';
import type { WeatherAddition } from './modules/workspace-foundation/f3-nation/weather-write.ts';
import { createNationWeatherWriter } from './modules/workspace-foundation/f3-nation/weather-write.ts';
import { createHomePublication } from './modules/workspace-foundation/home-publication.ts';
import { createHomeResults } from './modules/workspace-foundation/home-results.ts';
import {
  createSlackIngressRouter,
  provisionSlackRequestIndexes,
} from './modules/workspace-foundation/ingress.ts';
import { registerInstallationHandlers } from './modules/workspace-foundation/installation-handlers.ts';
import {
  BOT_SCOPES,
  createInstallationStore,
  createOAuthStateStore,
  provisionOAuthIndexes,
  readActiveInstaller,
} from './modules/workspace-foundation/installations.ts';
import { createRuntimeHealth, drainAndClose } from './modules/workspace-foundation/lifecycle.ts';
import { requireMember } from './modules/workspace-foundation/members.ts';
import type { Operation } from './modules/workspace-foundation/operations.ts';
import {
  createOperationRepository,
  provisionOperationIndexes,
} from './modules/workspace-foundation/operations.ts';
import {
  createRegionConnections,
  provisionRegionConnectionIndexes,
} from './modules/workspace-foundation/region-connections.ts';
import { provisionScoringProposalIndexes } from './modules/workspace-foundation/scoring-policies.ts';
import {
  regionSettingsHomeBlock,
  settingsHomeBlocks,
} from './modules/workspace-foundation/settings-home.ts';
import { setupHome } from './modules/workspace-foundation/setup-home.ts';
import { createTenantSlackClients } from './modules/workspace-foundation/tenant-slack.ts';
import { createTokenCipher } from './modules/workspace-foundation/token-crypto.ts';
import { displayWorkoutDate } from './shared/date-format.ts';
import { readRuntimeConfig } from './shared/runtime-config.ts';
import { actionBlock, button, plainText, sectionBlock } from './shared/slack-blocks.ts';
import { slackCommand } from './shared/slack-command.ts';

config();
const devSeed = loadDevSeed(process.env);
let developmentSeeder: ReturnType<typeof createDevConfigurationSeed> | undefined;
let pendingDevelopmentSeed: Promise<void> | undefined;
async function applyDevelopmentSeed() {
  if (!developmentSeeder) return;
  try {
    const result = await developmentSeeder.apply();
    app.logger.info(`Development configuration seed: ${result}.`);
  } catch {
    app.logger.warn(
      'Development seed not applied. Check the profile, current admin access and AO channel invitations, then restart or complete setup from Home.',
    );
  }
}

const {
  signingSecret,
  clientId,
  clientSecret,
  appId,
  tokenEncryptionKeysJson,
  port,
  slackApiUrl,
  slackOAuthRedirectUri,
  f3NationBaseUrl,
  f3NationAppKey,
} = readRuntimeConfig(process.env);
const command = slackCommand();
const uri = process.env.MONGODB_URI;
requireProductionDatabase(process.env);
if (!uri) throw new Error('MONGODB_URI is required for persistent Slack OAuth installations.');
const cipher = createTokenCipher(tokenEncryptionKeysJson);
const database = await connectDatabase({
  mode: databaseMode(process.env.DEV_DB_MODE),
  uri,
  databaseName: process.env.MONGODB_DATABASE ?? 'f3_yeti_dev',
});
try {
  await provisionOAuthIndexes(database.db);
  await provisionSlackRequestIndexes(database.db);
  await provisionOperationIndexes(database.db);
  await provisionSeasonIndexes(database.db);
  await provisionConfigurationIndexes(database.db);
  await provisionRegionConnectionIndexes(database.db);
  await provisionAdminSettingsIndexes(database.db);
  await provisionScoringProposalIndexes(database.db);
  await provisionScoringPreviewIndexes(database.db);
  await provisionScoringPreviewJobIndexes(database.db);
  await provisionScoringActivationJobIndexes(database.db);
  await provisionReportIndexes(database.db);
  await provisionCompetitionReportIndexes(database.db);
  await provisionAutomationIndexes(database.db);
  await database.db
    .collection('reportAutomationDrafts')
    .createIndexes([{ key: { expiresAt: 1 }, expireAfterSeconds: 0 }]);
  await provisionEntryIndexes(database.db);
  await provisionIngestionIndexes(database.db);
  await provisionSeasonBackfillIndexes(database.db);
  await provisionSourceResultIndexes(database.db);
  await provisionScoreGenerationIndexes(database.db);
  await provisionMessageViewIndexes(database.db);
  await provisionNationEditIndexes(database.db);
  await provisionDraftIndexes(database.db);
} catch {
  await database.close();
  throw new Error(
    'DATABASE_INITIALIZATION_FAILED: review schema/index health with restricted operator access.',
  );
}
const lookupSlackUser = (token: string, user: string) => app.client.users.info({ token, user });
const normalInstallationStore = createInstallationStore(
  database.db,
  appId,
  cipher,
  lookupSlackUser,
);
const installationStore: typeof normalInstallationStore = {
  ...normalInstallationStore,
  async storeInstallation(...args) {
    await normalInstallationStore.storeInstallation(...args);
    if (devSeed && args[0].team?.id === devSeed.teamId)
      pendingDevelopmentSeed = applyDevelopmentSeed();
  },
};
const workspaceContexts = createWorkspaceContextProvider(database.db, database.client, appId, {
  async lookup(context) {
    const install = await installationStore.fetchInstallation({
      teamId: context.teamId,
      isEnterpriseInstall: false,
      enterpriseId: undefined,
    });
    if (!install.bot?.token) throw new Error('INSTALLATION_UNAVAILABLE');
    return lookupSlackUser(install.bot.token, context.actorUserId);
  },
});
const seasons = createSeasonProvider(database.db, workspaceContexts);
export const regionConnections = createRegionConnections({
  db: database.db,
  contexts: workspaceContexts,
  cipher,
  baseUrl: f3NationBaseUrl ?? 'https://staging.api.f3nation.com',
});
const discoveryClient = createF3NationClient({ baseUrl: f3NationBaseUrl, apiKey: f3NationAppKey });
const discoveryDirectory = createF3Directory({
  get: async (path, query) => {
    if (path !== '/v1/org' || query?.['orgTypes[0]'] !== 'region')
      throw Error('REGION_DISCOVERY_ONLY');
    return discoveryClient.get(path, query, true);
  },
});
const nationApi: F3NationClient = {
  get: async () => {
    throw Error('REGIONAL_CONNECTION_REQUIRED');
  },
  forWorkspace: regionConnections.client,
};
const f3Directory: F3Directory = {
  searchRegions: discoveryDirectory.searchRegions,
  region: async (id, context) => {
    if (!context) throw Error('REGIONAL_CONNECTION_REQUIRED');
    return (await regionConnections.directory(context)).region(id);
  },
};
const configuration = createConfigurationProvider(
  database.db,
  workspaceContexts,
  () => new Date(),
  f3Directory,
  command !== '/yeti-dev',
);
configuration.registerSetupCheck(seasons.rawSeasonReadiness);
configuration.registerConnectionGuard(regionConnections.assertLinked);
seasons.registerConfigurationReader(configuration.rawConfiguration);
seasons.registerSeasonPolicyMigration(async (c, season, session) => {
  const config = await configuration.rawConfiguration(c, session);
  if (!config) return season;
  return migrateSeasonPolicy(
    database.db,
    c,
    season,
    config,
    session,
    configuration.readScoringPolicy,
  );
});
export const adminPanels: { season?: SeasonAdminPanel } = {};
registerSeasonAdminPanel((panel) => {
  adminPanels.season = panel;
}, seasons);
const operations = createOperationRepository(database.db, workspaceContexts.assertActive);
const operationHandlers: Record<string, (job: Operation) => Promise<HandlerResult>> = {};
const dispatcher = createOperationDispatcher({
  repository: operations,
  handlers: operationHandlers,
  onError: () => app.logger.error('Operation dispatcher failed.'),
});
let receiveNationMessage: ((body: unknown) => Promise<void>) | undefined;
const router = Router();

export const runtimeHealth = createRuntimeHealth(
  () => database.db.command({ ping: 1 }, { timeoutMS: 1000 }),
  process.env.APP_REVISION,
);
router.use((request, response, next) => {
  if (runtimeHealth.draining && !request.path.startsWith('/health/')) {
    response.sendStatus(503);
    return;
  }
  next();
});

router.use(
  createSlackIngressRouter(database.db, signingSecret, async (body) => {
    if (!receiveNationMessage) throw new Error('INGESTION_NOT_READY');
    await receiveNationMessage(body);
  }),
);

const receiver = new ExpressReceiver({
  signingSecret,
  processBeforeResponse: true,
  clientId,
  clientSecret,
  redirectUri: slackOAuthRedirectUri,
  scopes: [...BOT_SCOPES],
  installationStore,
  router,
  installerOptions: {
    authVersion: 'v2',
    redirectUriPath: '/slack/oauth_redirect',
    stateStore: createOAuthStateStore(database.db),
    clientOptions: { slackApiUrl },
    callbackOptions: {
      failure(error, options, request, response) {
        if (error.message !== 'SLACK_INSTALLER_UNVERIFIED')
          return defaultCallbackFailure(error, options, request, response);
        response.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        response.end(
          'The Slack installer could not be verified as an active local workspace member. Start a fresh installation with an eligible member account. Workspace app approval and removal permissions are managed in Slack.',
        );
      },
    },
  },
});
receiver.router.get('/health/live', (_request, response) =>
  response.json({ status: 'live', revision: runtimeHealth.revision }),
);
receiver.router.get('/health/ready', async (_request, response) => {
  const health = await runtimeHealth.readiness();
  response.status(health.status === 'ready' ? 200 : 503).json(health);
});

export const app = new App({
  receiver,
  clientOptions: { slackApiUrl },
});

const tenantSlack = createTenantSlackClients(app.client, installationStore);
const settings = createAdminSettingsProvider(database.db, workspaceContexts);
const scoring = createScoringPreviewProvider({
  db: database.db,
  contexts: workspaceContexts,
  configuration,
  seasonDateEffects: (c, id, bounds, session) =>
    reportAutomations.seasonImpact(c, id, bounds, session),
});
export const generationPublication = createGenerationPublication({
  db: database.db,
  contexts: workspaceContexts,
  configuration,
});
export const recalculations = createScoringRecalculations({
  db: database.db,
  contexts: workspaceContexts,
  configuration,
  previews: scoring,
});
const scoringJobs = createScoringPreviewJobs({
  db: database.db,
  appId,
  contexts: workspaceContexts,
  operations,
  scoring,
  latestOperationUpdatedAt: async (context) => (await recalculations.latest(context))?.updatedAt,
  publishOutcome: publishAdminOutcome,
  async presentPreview(c, viewId, previewId, error, editorDraftId) {
    const preview = previewId ? await scoring.inspect(c, previewId) : undefined;
    const draftId = preview?.editorDraftId ?? editorDraftId;
    const draft = draftId ? await createWizardRepository(database.db).get(c, draftId) : undefined;
    if (draft) {
      if (
        draft.viewId !== viewId ||
        draft.status !== 'editing' ||
        (preview?.editorDraftVersion !== undefined && draft.version !== preview.editorDraftVersion)
      )
        return;
    }
    await app.client.views.update({
      token: await tenantSlack.token(c.teamId),
      view_id: viewId,
      view: preview
        ? seasonScoringPreviewView(preview)
        : {
            type: 'modal',
            ...(draft
              ? {
                  callback_id: 'yeti_setup_submit',
                  private_metadata: JSON.stringify({ id: draft._id, version: draft.version }),
                  notify_on_close: true,
                }
              : {}),
            title: plainText('Scoring preview'),
            close: plainText('Close'),
            blocks: [
              sectionBlock(error ?? 'Preview failed. Reopen this season to recover your edits.'),
              ...(editorDraftId
                ? [actionBlock(button('Back to edits', 'yeti_scoring_back', editorDraftId))]
                : []),
            ],
          },
    });
  },
});
export const activationJobs = createScoringActivationJobs({
  db: database.db,
  appId,
  contexts: workspaceContexts,
  operations,
  previews: scoring,
  recalculations,
  publication: generationPublication,
  async presentOperation(c, viewId, operation, error, editorDraftId) {
    if (operation?.status === 'completed' && operation.seasonId) {
      try {
        const preview = await scoring.retained(c, operation.previewId);
        if (preview.editorDraftId) {
          const repository = createWizardRepository(database.db);
          const draft = await repository.get(c, preview.editorDraftId);
          if (
            draft.status === 'editing' &&
            draft.viewId === viewId &&
            draft.version === preview.editorDraftVersion
          )
            await repository.replace(c, draft, {
              ...draft,
              status: 'saved',
              version: draft.version + 1,
            });
        }
      } catch {
        /* Another authorized admin can finish the operation without owning its original editor. */
      }
    }
    await app.client.views.update({
      token: await tenantSlack.token(c.teamId),
      view_id: viewId,
      view: operation
        ? seasonScoringProgressView(operation)
        : {
            type: 'modal',
            title: plainText('Scoring changes'),
            close: plainText('Close'),
            blocks: [
              sectionBlock(error ?? 'Changes could not be applied. Reopen the season to retry.'),
              ...(editorDraftId
                ? [actionBlock(button('Back to edits', 'yeti_scoring_back', editorDraftId))]
                : []),
            ],
          },
    });
  },
  publishOutcome: publishAdminOutcome,
});
seasons.registerUnlockCatchup(async (context, season, session, reason, key) => {
  const operation = await recalculations.startUnlockCatchup(context, season, session, reason, key);
  await activationJobs.enqueueOperation(context, operation, session);
  return operation._id;
});
const homeResults = createHomeResults(database.db);
const homePublication = createHomePublication(database.db);
const homeSlack = new WebClient(undefined, {
  slackApiUrl,
  timeout: 10_000,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
});
async function adminPanelBlocks(context: WorkspaceContext, seasonPage = 0, setupReady?: boolean) {
  if (!(setupReady ?? (await configuration.getSetupStatus(context)).ready)) {
    const saved = await configuration.configurationForRegionEditor(context);
    return [...(saved ? [regionSettingsHomeBlock(saved)] : []), ...adminSettingsHomeBlocks()];
  }
  const [config, catalog, admins] = await Promise.all([
    configuration.rawConfiguration(context),
    seasons.listSeasons(context),
    settings.load(context),
  ]);
  if (!config) return adminSettingsHomeBlocks();
  return [
    ...settingsHomeBlocks(config, admins.adminUserIds),
    ...seasonAdminHomeBlocks(catalog, seasonPage),
    ...browserHomeBlocks(),
    ...automationHomeBlocks(),
  ];
}
async function publishAdminOutcome(
  context: WorkspaceContext,
  notice: string,
  action?: { id: string; startedAt: Date },
) {
  if (action)
    await homeResults.record(
      context,
      {
        id: action.id,
        message: notice,
        status: /not saved|failed|could not|not complete/i.test(notice) ? 'failure' : 'success',
      },
      action.startedAt,
    );
  await queueHome(context);
}
async function queueHome(context: WorkspaceContext) {
  await operations.enqueue(context, {
    operationKey: `home:${context.actorUserId}:${crypto.randomUUID()}`,
    type: 'home-refresh',
    payloadRef: context.actorUserId,
  });
}
operationHandlers['home-refresh'] = async (job) => {
  const context = await workspaceContexts.resolveWorkspaceContext({
    teamId: job.teamId,
    actorUserId: job.payloadRef,
    appId,
  });
  if (context.regionId !== job.regionId) return { status: 'failed', resultCode: 'HOME_FORBIDDEN' };
  await requireMember(
    context,
    context.actorUserId,
    await tenantSlack.channels(context),
    workspaceContexts.assertActive,
  );
  const token = await tenantSlack.token(context.teamId);
  const sent = await homePublication.publish(
    context,
    async (page) => {
      let isAdmin = true;
      try {
        await workspaceContexts.requireAdmin(context);
      } catch {
        isAdmin = false;
      }
      const status = await configuration.getSetupStatus(context);
      const draft =
        isAdmin && !status.ready
          ? await createWizardRepository(database.db).latest(context)
          : undefined;
      return setupHome(
        status,
        isAdmin,
        undefined,
        draft?.status === 'editing' ? draft._id : undefined,
        isAdmin ? await adminPanelBlocks(context, page, status.ready) : [],
        isAdmin ? await homeResults.read(context) : undefined,
        isAdmin ? await backfillHome(context) : undefined,
      );
    },
    (view) =>
      homeSlack.views.publish({ token, user_id: context.actorUserId, view }).then(() => undefined),
  );
  return sent
    ? { status: 'succeeded', resultCode: 'HOME_PUBLISHED' }
    : { status: 'pending', resultCode: 'HOME_BUSY', retryAfterMs: 500 };
};
app.action('yeti_home_result_dismiss', async ({ ack, body }) => {
  await ack();
  if (!body.team?.id || !('actions' in body)) return;
  const c = await workspaceContexts.resolveWorkspaceContext({
    teamId: body.team.id,
    actorUserId: body.user.id,
    appId,
  });
  const action = body.actions[0];
  if (action && 'value' in action && action.value) await homeResults.dismiss(c, action.value);
  await publishAdminOutcome(c, '');
});
app.action(/^yeti_seasons_page_(previous|next)$/, async ({ ack, body }) => {
  await ack();
  if (!body.team?.id || !('actions' in body)) return;
  const c = await workspaceContexts.resolveWorkspaceContext({
    teamId: body.team.id,
    actorUserId: body.user.id,
    appId,
  });
  await workspaceContexts.requireAdmin(c);
  const action = body.actions[0];
  const page = Number(action && 'value' in action ? action.value : 0);
  if (!Number.isInteger(page) || page < 0) return;
  await homePublication.page(c, page);
  await queueHome(c);
});
operationHandlers['admin-settings-save'] = registerAdminSettingsRuntime({
  app,
  appId,
  contexts: workspaceContexts,
  settings,
  operations,
  tenantSlack,
  publishOutcome: publishAdminOutcome,
});
operationHandlers['season-lock'] = registerSeasonHomeRuntime({
  app,
  appId,
  contexts: workspaceContexts,
  seasons,
  operations,
  publishOutcome: publishAdminOutcome,
});
operationHandlers['scoring-preview'] = scoringJobs.worker;
operationHandlers['scoring-activation'] = activationJobs.worker;
registerScoringHomeRuntime({
  app,
  appId,
  contexts: workspaceContexts,
  configuration,
  scoring,
  jobs: scoringJobs,
  async discardEditor(c, previewId, viewId) {
    const preview = await scoring.retained(c, previewId);
    if (!preview.editorDraftId) return;
    const repository = createWizardRepository(database.db);
    const draft = await repository.get(c, preview.editorDraftId);
    if (
      draft.status === 'editing' &&
      draft.viewId === viewId &&
      draft.version === preview.editorDraftVersion
    )
      await repository.replace(c, draft, {
        ...draft,
        status: 'cancelled',
        version: draft.version + 1,
      });
  },
  async returnToEditor(c, draftId, viewId) {
    const draft = await createWizardRepository(database.db).get(c, draftId);
    await workspaceContexts.requireAdmin(c);
    if (draft.viewId !== viewId || draft.status !== 'editing')
      throw new Error('DRAFT_VIEW_CONFLICT');
    const updated = await createWizardRepository(database.db).replace(c, draft, {
      ...draft,
      expectedRevision:
        (await configuration.rawConfiguration(c))?.revision ?? draft.expectedRevision,
      version: draft.version + 1,
    });
    return wizardView(updated);
  },
  activation: activationJobs,
  publishOutcome: publishAdminOutcome,
});

const ledgerReports = createLedgerReportReads({
  db: database.db,
  client: database.client,
  async authorize(context) {
    if (isAutomationContext(context)) {
      await workspaceContexts.assertActive(context);
      return;
    }
    await requireMember(
      context,
      context.actorUserId,
      await tenantSlack.channels(context),
      workspaceContexts.assertActive,
    );
  },
  readConfigured: configuration.readConfigured,
});
export const reportSnapshots = createReportSnapshots({
  db: database.db,
  lookupLabels: createSlackReportLabelLookup(tenantSlack.channels),
  ledger: ledgerReports,
});

export const entries = createEntryProvider({
  db: database.db,
  client: database.client,
  foundation: {
    assertActive: workspaceContexts.assertActive,
    fenceActive: workspaceContexts.fenceActive,
    assertConfigured: configuration.assertConfigured,
    readConfigured: configuration.readConfigured,
    readScoringPolicy: configuration.readScoringPolicy,
    withAdminCommit: workspaceContexts.withAdminCommit,
  },
  slack: tenantSlack.channels,
});

const automaticReplies = createAutomaticReplyDispatcher({
  client: database.client,
  configuration: {
    async rawConfiguration(context, session) {
      try {
        return await configuration.readIngestionConfiguration(context, undefined, session);
      } catch (error) {
        if (error instanceof Error && error.message === 'AUTOMATIC_CAPTURE_DISABLED')
          return undefined;
        throw error;
      }
    },
    assertConfigured: configuration.readIngestionConfiguration,
  },
});
export const summaries = createSummaryRuntime({
  db: database.db,
  app,
  appId,
  contexts: workspaceContexts,
  installations: installationStore,
  operations,
  entries,
  configuration,
  automaticReplies,
  deliveryClient: (token) =>
    new WebClient(token, {
      slackApiUrl,
      timeout: 10000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    }),
});
let stopSummaries: (() => Promise<void>) | undefined;
let stopPrivateReceipts: (() => Promise<void>) | undefined;

const sourceInbox = createSourceInbox(database.db, database.client);
async function nationSlack(context: WorkspaceContext): Promise<IngestionSlack> {
  const web = new WebClient(await tenantSlack.token(context.teamId), {
    slackApiUrl,
    timeout: 10000,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  });
  return {
    users: { info: (args) => web.users.info(args), list: (args) => web.users.list(args) },
    conversations: {
      info: (args) => web.conversations.info(args),
      members: (args) => web.conversations.members(args),
      list: (args) => web.conversations.list(args),
    },
    async message(channelId, messageTs) {
      const result = await web.conversations.history({
        channel: channelId,
        oldest: messageTs,
        latest: messageTs,
        inclusive: true,
        limit: 1,
      });
      if (!result.ok || result.messages?.length !== 1 || result.messages[0].ts !== messageTs)
        throw new Error('SOURCE_MESSAGE_UNAVAILABLE');
      return result.messages[0];
    },
  };
}

export const sourceResults = createSourceResults({
  nationEditing: true,
  db: database.db,
  configuration,
  automaticReplies,
  resolve: workspaceContexts.resolveAutomationContext.bind(workspaceContexts),
  fenceSource: sourceInbox.fenceResult,
  authorize: async (context, channel) => {
    const web = new WebClient(await tenantSlack.token(context.teamId), {
      slackApiUrl,
      timeout: 10000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    });
    await requirePublicLocalChannel(
      context,
      channel,
      {
        users: { info: (a) => web.users.info(a) },
        conversations: {
          info: (a) => web.conversations.info(a),
          members: (a) => web.conversations.members(a),
        },
      },
      workspaceContexts.assertActive,
    );
  },
  async entry(context, entryId) {
    const state = await entries.getSummaryState(context, entryId);
    return {
      primary: state.entry.nationReference?.source,
      suppressAutomaticSummary: state.entry.nationReference
        ? await automaticNationLedger.suppressAutomaticSummary(
            context,
            entryId,
            state.entry.nationReference.eventInstanceId,
          )
        : false,
      link: await summaries.delivery.currentLink(context, entryId),
    };
  },
  reserveSlot: (context, now) => operations.reserveDeliverySlot(context, now, 1100),
  deferSlot: (context, until) => operations.deferDeliverySlot(context, until),
  async slack(context) {
    const web = new WebClient(await tenantSlack.token(context.teamId), {
      slackApiUrl,
      timeout: 10000,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    });
    return {
      async post(channel, thread_ts, message) {
        const result = await web.chat.postMessage({
          channel,
          thread_ts,
          ...message,
          unfurl_links: false,
          unfurl_media: false,
        });
        if (!result.ok || !result.ts || result.channel !== channel)
          throw new Error('SLACK_OUTCOME_UNKNOWN');
        return result.ts;
      },
      async update(channel, ts, message) {
        const result = await web.chat.update({ channel, ts, ...message });
        if (!result.ok) throw new Error('SLACK_OUTCOME_UNKNOWN');
      },
    };
  },
});
const automaticNationLedger = createNationEntryProvider({
  db: database.db,
  client: database.client,
  foundation: { ...workspaceContexts, ...configuration },
});
export const automaticIngestion = createAutomaticIngestion({
  appId,
  contexts: workspaceContexts,
  configuration,
  inbox: sourceInbox,
  result: sourceResults.queue,
  capture: createNationCapture(automaticNationLedger),
  api: nationApi,
  directory: f3Directory,
  slack: nationSlack,
});
receiveNationMessage = automaticIngestion.receive;
let stopBackfill: (() => Promise<void>) | undefined;
let stopIngestion: (() => Promise<void>) | undefined;
let stopSourceResults: (() => Promise<void>) | undefined;

const nationViews = createMessageViews(database.db);
const authorizeNationMember = async (context: WorkspaceContext) => {
  await requireMember(
    context,
    context.actorUserId,
    await nationSlack(context),
    workspaceContexts.assertActive,
  );
};
const resolveNationActor = async (context: WorkspaceContext) => {
  return resolveNationWeatherActor(await regionConnections.client(context), {
    teamId: context.teamId,
    userId: context.actorUserId,
  });
};
const manualNationLedger = createNationEntryProvider({
  db: database.db,
  client: database.client,
  manual: true,
  foundation: {
    ...workspaceContexts,
    ...configuration,
    readManualConfiguration: configuration.assertConfigured,
    authorizeManual: authorizeNationMember,
  },
});
const manualNationWorkouts = createManualNationWorkouts({
  api: nationApi,
  directory: f3Directory,
  configuration,
  entries,
  views: nationViews,
  inbox: sourceInbox,
  assertActive: workspaceContexts.assertActive,
  slack: nationSlack,
  begin: manualNationLedger.begin,
  authorizeBackfill: (...args) => seasonBackfill.authorize(...args),
});
async function writerFor(input: WeatherAddition) {
  const context = await workspaceContexts.resolveWorkspaceContext({
    teamId: input.actor.teamId,
    actorUserId: input.actor.userId,
    appId,
  });
  return createNationWeatherWriter({
    api: await regionConnections.client(context),
    authorize: async (addition) => {
      await authorizeNationMember(context);
      if ((await resolveNationActor(context)) !== addition.actor.nationUserId)
        throw Error('NATION_ACTOR_CHANGED');
    },
  });
}
const nationWeatherWriter = {
  add: async (input: WeatherAddition) => (await writerFor(input)).add(input),
  recover: async (input: WeatherAddition) => (await writerFor(input)).recover(input),
};
export const nationEdits = createNationEdits({
  repository: createNationEditRepository(database.db),
  workouts: manualNationWorkouts,
  ledger: manualNationLedger,
  writer: nationWeatherWriter,
  resolve: (teamId, actorUserId) =>
    workspaceContexts.resolveWorkspaceContext({ teamId, actorUserId, appId }),
  authorizeLocal: authorizeNationMember,
  assertActive: workspaceContexts.assertActive,
  resolveNationActor,
});
const seasonBackfill = createSeasonBackfill({
  db: database.db,
  configuration,
  api: regionConnections.client,
  edits: nationEdits,
  resolve: (teamId, actorUserId) =>
    workspaceContexts.resolveWorkspaceContext({ teamId, actorUserId, appId }),
  requireAdmin: workspaceContexts.requireAdmin,
  withAdminCommit: workspaceContexts.withAdminCommit,
  queueOutcome: (context, transitionId, message, session) =>
    operations.enqueue(
      context,
      {
        operationKey: `season-backfill-outcome:${transitionId}`,
        type: 'season-backfill-outcome',
        payloadRef: JSON.stringify({ userId: context.actorUserId, message }),
      },
      session,
    ),
  notify: queueHome,
});
const backfillHome = registerSeasonBackfillRuntime({
  app,
  backfill: seasonBackfill,
  resolve: (teamId, actorUserId) =>
    workspaceContexts.resolveWorkspaceContext({ teamId, actorUserId, appId }),
});
const nationEditor = registerNationEditRuntime({
  openManual: async (context, client) =>
    (await manualCapture.open(context, 'app-home', client)).view,
  authorizeLocal: authorizeNationMember,
  app,
  edits: nationEdits,
  workouts: manualNationWorkouts,
  directory: f3Directory,
  entries,
  views: nationViews,
  configuration,
  resolve: (teamId, actorUserId) =>
    workspaceContexts.resolveWorkspaceContext({ teamId, actorUserId, appId }),
  entryLink: summaries.delivery.currentLink,
  updateSaveResult: async (teamId, reference, view) => {
    const web = new WebClient(await tenantSlack.token(teamId), {
      slackApiUrl,
      timeout: 2500,
      retryConfig: { retries: 0 },
      rejectRateLimitedCalls: true,
    });
    await web.views.update({
      ...('viewId' in reference
        ? { view_id: reference.viewId }
        : { external_id: reference.externalId }),
      view,
    });
  },
});
const manualLinkRefresh = createManualLinkRefresh({
  ledger: automaticNationLedger,
  entries,
  contexts: workspaceContexts,
  configuration,
  api: nationApi,
  directory: f3Directory,
  slack: nationSlack,
});
let stopNationEdits: (() => Promise<void>) | undefined;
let stopManualLinkRefresh: (() => Promise<void>) | undefined;

const drafts = createDraftRepository(database.db, database.client);
export const manualCapture = createManualCapture({
  drafts,
  configuration,
  entries,
  assertActive: workspaceContexts.assertActive,
  enqueue: operations.enqueue,
  entryLink: summaries.delivery.currentLink,
  requireAdmin: workspaceContexts.requireAdmin,
});
// Remote message outcomes are owned by the durable receipt worker, not SDK retries.
const privateReceiptSlack = new WebClient(undefined, {
  slackApiUrl,
  timeout: 10_000,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
});
operationHandlers['season-backfill-outcome'] = async (job) => {
  const { userId, message } = z
    .object({
      userId: z.string().regex(/^[UW][A-Z0-9]+$/),
      message: z.string().min(1).max(400),
    })
    .parse(JSON.parse(job.payloadRef));
  const context = await workspaceContexts.resolveWorkspaceContext({
    teamId: job.teamId,
    actorUserId: userId,
    appId,
  });
  if (context.regionId !== job.regionId)
    return { status: 'failed', resultCode: 'BACKFILL_OUTCOME_FORBIDDEN' };
  await workspaceContexts.requireAdmin(context);
  await requireMember(
    context,
    userId,
    await tenantSlack.channels(context),
    workspaceContexts.assertActive,
  );
  const token = await tenantSlack.token(context.teamId);
  const wait = await operations.reserveDeliverySlot(job, new Date(), 1100);
  if (wait > 0) return { status: 'pending', resultCode: 'BACKFILL_DM_WAIT', retryAfterMs: wait };
  if (!(await operations.markSending(job)))
    return { status: 'failed', resultCode: 'BACKFILL_DM_LEASE_LOST' };
  try {
    const result = await privateReceiptSlack.chat.postMessage({
      token,
      channel: userId,
      text: message,
      mrkdwn: false,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!result.ok || !result.channel?.startsWith('D') || !result.ts)
      return { status: 'uncertain', resultCode: 'BACKFILL_DM_OUTCOME_UNKNOWN' };
    return { status: 'succeeded', resultCode: 'BACKFILL_DM_SENT', resultRef: result.ts };
  } catch (error) {
    const seconds =
      typeof error === 'object' && error !== null && 'retryAfter' in error
        ? Number(error.retryAfter)
        : NaN;
    if (Number.isFinite(seconds) && seconds > 0) {
      const retryAfterMs = Math.min(300_000, Math.ceil(seconds * 1000));
      await operations.deferDeliverySlot(job, new Date(Date.now() + retryAfterMs));
      return { status: 'pending', resultCode: 'SLACK_RATE_LIMITED', retryAfterMs };
    }
    return { status: 'uncertain', resultCode: 'BACKFILL_DM_OUTCOME_UNKNOWN' };
  }
};
export const privateReceipts = createPrivateReceiptDelivery({
  repository: createPrivateReceiptRepository(database.db),
  resolve: (row) =>
    workspaceContexts.resolveWorkspaceContext({
      teamId: row.teamId,
      actorUserId: row.actorUserId,
      appId,
    }),
  load: (context, row) => drafts.get(context, row.draftId),
  authorize: async (context) =>
    requireMember(
      context,
      context.actorUserId,
      await tenantSlack.channels(context),
      workspaceContexts.assertActive,
    ),
  confirmation: summaries.delivery.confirmation,
  reserve: (context) => operations.reserveDeliverySlot(context, new Date(), 1100),
  post: async (context, actorUserId, text, blocks) => {
    const response = await privateReceiptSlack.chat.postMessage({
      token: await tenantSlack.token(context.teamId),
      channel: actorUserId,
      text,
      blocks,
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!response.ok || !response.channel?.startsWith('D') || !response.ts)
      throw new Error('PRIVATE_RECEIPT_OUTCOME_UNKNOWN');
    return { channel: response.channel, ts: response.ts };
  },
  update: async (context, reference, text, blocks) => {
    if (!reference.channel.startsWith('D')) throw new Error('PRIVATE_RECEIPT_DESTINATION_INVALID');
    const response = await privateReceiptSlack.chat.update({
      token: await tenantSlack.token(context.teamId),
      channel: reference.channel,
      ts: reference.ts,
      text,
      blocks,
    });
    if (!response.ok) throw new Error('PRIVATE_RECEIPT_OUTCOME_UNKNOWN');
  },
});
const competitionReports = createCompetitionReports({
  db: database.db,
  ledger: ledgerReports,
  lookupLabels: createSlackReportLabelLookup(tenantSlack.channels),
  async entryLink(c, id) {
    const link = await summaries.delivery.currentLink(c, id);
    if (!link) return undefined;
    const channelId = new URL(link).searchParams.get('id');
    if (!channelId) return undefined;
    await requirePublicLocalDestination(
      c,
      channelId,
      c.actorUserId,
      await tenantSlack.channels(c),
      workspaceContexts.assertActive,
    );
    return link;
  },
});
const authorizeReportDestination = async (c: WorkspaceContext, channelId: string) =>
  requirePublicLocalDestination(
    c,
    channelId,
    c.actorUserId,
    await tenantSlack.channels(c),
    workspaceContexts.assertActive,
  );
const resolveReportContext = (teamId: string, actorUserId: string) =>
  workspaceContexts.resolveWorkspaceContext({ teamId, actorUserId, appId });
const reportDeliverySlack = new WebClient(undefined, {
  slackApiUrl,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
});
const reportSharing = createReportSharing({
  db: database.db,
  reports: competitionReports,
  operations,
  resolve: resolveReportContext,
  authorize: authorizeReportDestination,
  async post(c, channelId, message) {
    const result = await reportDeliverySlack.chat.postMessage({
      token: await tenantSlack.token(c.teamId),
      channel: channelId,
      ...message,
      unfurl_links: false,
      unfurl_media: false,
      parse: 'none',
    });
    if (!result.ok || !result.ts || result.channel !== channelId)
      throw new Error('REPORT_POST_OUTCOME_UNKNOWN');
    return { ts: result.ts };
  },
});
operationHandlers['report-share'] = reportSharing.deliver;
async function automationCatalog(c: WorkspaceContext) {
  const config = await configuration.rawConfiguration(c);
  if (!config) throw new Error('SETUP_REQUIRED');
  return { config, seasons: await seasons.listSeasons(c) };
}
export const reportAutomationEngine = createAutomationEngine({
  db: database.db,
  client: database.client,
  contexts: workspaceContexts,
  configuration,
  catalog: automationCatalog,
  ledger: ledgerReports,
  operations,
  lookupLabels: createSlackReportLabelLookup(tenantSlack.channels),
  async authorize(c, channelId) {
    await requirePublicLocalChannel(
      c,
      channelId,
      await tenantSlack.channels(c),
      workspaceContexts.assertActive,
    );
  },
  async preparePost(c, channelId, message, run) {
    const token = await tenantSlack.token(c.teamId);
    return () =>
      reportDeliverySlack.chat
        .postMessage({
          token,
          channel: channelId,
          ...message,
          metadata: { event_type: 'yeti_scheduled_report', event_payload: { run_id: run._id } },
          unfurl_links: false,
          unfurl_media: false,
          parse: 'none',
        })
        .then((result) => {
          if (
            !result.ok ||
            !result.ts ||
            !/^\d+\.\d+$/.test(result.ts) ||
            result.channel !== channelId
          )
            throw new Error('AUTOMATION_POST_UNKNOWN');
          return { ts: result.ts };
        });
  },
});
export const reportAutomations = createAutomationStore({
  db: database.db,
  contexts: workspaceContexts,
  catalog: automationCatalog,
  authorize: authorizeReportDestination,
  validatePreview: reportAutomationEngine.preview,
  async fence(c, readId, revision, session) {
    await configuration.assertConfigured(c, revision, session);
    await ledgerReports.fenceRead(c, readId, session);
  },
});
const automationDrafts = createAutomationDrafts(database.db);
operationHandlers['scheduled-report'] = reportAutomationEngine.deliver;
const automationRuntime = registerAutomationRuntime({
  app,
  client: database.client,
  store: reportAutomations,
  drafts: automationDrafts,
  engine: reportAutomationEngine,
  operations,
  reports: competitionReports,
  resolve: resolveReportContext,
  async requireAdmin(c) {
    await workspaceContexts.requireAdmin(c);
    await requireMember(
      c,
      c.actorUserId,
      await tenantSlack.channels(c),
      workspaceContexts.assertActive,
    );
  },
  authorizeViewer: authorizeReportDestination,
  async updateView(c, viewId, view) {
    await app.client.views.update({
      token: await tenantSlack.token(c.teamId),
      view_id: viewId,
      view,
    });
  },
  publish: publishAdminOutcome,
});
operationHandlers['automation-save'] = automationRuntime.save;
operationHandlers['automation-preview'] = automationRuntime.preview;
let stopScheduledReports: (() => Promise<void>) | undefined;
const reportRuntime = registerReportRuntime({
  app,
  reports: competitionReports,
  sharing: reportSharing,
  resolve: resolveReportContext,
  authorize: authorizeReportDestination,
  assertReady: configuration.assertConfigured,
});
const adminEntries = createAdminEntries({
  db: database.db,
  client: database.client,
  contexts: workspaceContexts,
  readConfigured: configuration.readConfigured,
  authorizeMember: async (c) =>
    requireMember(c, c.actorUserId, await tenantSlack.channels(c), workspaceContexts.assertActive),
});
const browserStates = createBrowserState(database.db);
operationHandlers['entry-lifecycle'] = registerAdminBrowser({
  app,
  ledger: adminEntries,
  states: browserStates,
  capture: manualCapture,
  resolve: resolveReportContext,
  requireAdmin: workspaceContexts.requireAdmin,
  openNation: nationEditor.openEntry,
  enqueue: operations.enqueue,
  publish: async (c, outcome) =>
    outcome ? publishAdminOutcome(c, outcome.message, outcome.action) : queueHome(c),
  labels: createReportLabels(database.db, createSlackReportLabelLookup(tenantSlack.channels)),
});
operationHandlers['manual-entry-save'] = registerManualCapture({
  browserChanged: async (c, saved) => {
    try {
      await workspaceContexts.requireAdmin(c);
      if (!saved) {
        await queueHome(c);
        return;
      }
      const { entry, action } = saved;
      const state = await browserStates.latest(c);
      const message =
        state && !matchesAdminQuery(state.query, { ...entry, aoId: entry.workoutReference.aoId })
          ? 'Entry saved. It no longer matches your browser filters. Your filters are retained.'
          : 'Entry saved. Manage Entries keeps your filters and refreshes its workout-time order; the entry’s position may have changed.';
      await publishAdminOutcome(c, message, action);
    } catch {
      /* Individual PAX edits do not publish admin Home. */
    }
  },
  reportCommand: reportRuntime.command,
  app,
  appId,
  capture: manualCapture,
  openNation: nationEditor.openEntry,
  openNationResult: nationEditor.openResult,
  drafts,
  contexts: workspaceContexts,
  configuration,
  tenantSlack,
  summaries,
});

let stopping: Promise<void> | undefined;
export function stopApp(): Promise<void> {
  if (stopping) return stopping;
  runtimeHealth.drain();
  stopping = (async () => {
    const workers = [
      stopSummaries,
      stopIngestion,
      stopBackfill,
      stopNationEdits,
      stopManualLinkRefresh,
      stopSourceResults,
      stopPrivateReceipts,
      stopScheduledReports,
    ].map((stop) => stop?.());
    workers.push(dispatcher.stop());
    nationEditor.stop();
    // Stop accepting HTTP work and finish accepted requests before closing shared persistence.
    await drainAndClose([pendingDevelopmentSeed, app.stop(), ...workers], database.close);
  })();
  return stopping;
}

for (const signal of ['SIGTERM', 'SIGINT'] as const)
  process.once(signal, () => {
    const deadline = setTimeout(() => process.exit(1), 25000);
    deadline.unref();
    void stopApp().then(
      () => clearTimeout(deadline),
      () => {
        app.logger.error('Shutdown failed; durable leases remain available for recovery.');
        process.exitCode = 1;
      },
    );
  });

const adminConfiguration = createAdminConfiguration(
  database.db,
  workspaceContexts,
  configuration,
  seasons,
  settings,
);
if (devSeed) {
  developmentSeeder = createDevConfigurationSeed({
    ensureConnection: async (context) => {
      const saved = await regionConnections.status(context);
      if (saved?.connected) return true;
      if (!devSeed.apiKey) return false;
      const officialRegionId = devSeed.configuration.f3NationRegionId;
      if (!officialRegionId) throw Error('F3_REGION_REQUIRED');
      await regionConnections.save(
        context,
        officialRegionId,
        devSeed.apiKey,
        saved?.version ?? 0,
        crypto.randomUUID(),
      );
      return true;
    },
    directory: f3Directory,
    seed: devSeed,
    installerFor: (teamId) => readActiveInstaller(database.db, appId, teamId),
    appId,
    contexts: workspaceContexts,
    backend: adminConfiguration,
    channels: tenantSlack.channels,
  });
  await applyDevelopmentSeed();
}
operationHandlers['configuration-save'] = registerConfigurationRuntime({
  regionConnections,
  directory: f3Directory,
  app,
  appId,
  db: database.db,
  contexts: workspaceContexts,
  configuration,
  adminPanels: adminPanelBlocks,
  startBackfill: seasonBackfill.start,
  adminStatus: backfillHome,
  homeResult: homeResults.read,
  publishHome: queueHome,
  publishOutcome: publishAdminOutcome,
  async recoverScoring(c, draft, viewId) {
    const operation = await recalculations.latest(c, draft.selectedSeasonId);
    if (operation && operation.status !== 'completed') {
      if (operation.status !== 'error')
        await activationJobs.queueResume(c, {
          requestId: `reopen:${viewId}:${operation._id}:${operation.version}`,
          operationId: operation._id,
          viewId,
        });
      return seasonScoringProgressView(operation);
    }
    const preview = await scoring.latest(c, draft.selectedSeasonId);
    if (
      !draft.scoringReadOnly &&
      preview &&
      preview.expiresAt > new Date() &&
      preview.editorDraftId === draft._id &&
      (!operation || preview.createdAt > operation.createdAt)
    ) {
      try {
        return seasonScoringPreviewView(await scoring.inspect(c, preview._id));
      } catch {
        /* Retained edits can produce a current preview. */
      }
    }
    if (operation?.status === 'completed')
      return {
        ...wizardView(draft),
        blocks: [
          sectionBlock(
            `🟢 *Success* — Temperature ranges and points were published for ${operation.seasonLabel ?? 'this season'}.`,
          ),
          ...wizardView(draft).blocks,
        ],
      };
    return undefined;
  },
  async previewScoring(c, draft, viewId) {
    if (!draft.selectedSeasonId) throw new Error('SEASON_REQUIRED');
    await scoringJobs.queueProposal(c, {
      requestId: `season-preview:${draft._id}:${draft.version}`,
      revision: draft.expectedRevision,
      bands: wizardProposal(draft).configuration.scoringBands,
      seasonId: draft.selectedSeasonId,
      editorDraftId: draft._id,
      editorDraftVersion: draft.version,
      ...(draft.group === 'seasons'
        ? {
            seasonEdit: {
              ...draft.content.seasons.find((s) => s.id === draft.selectedSeasonId),
              timezone: draft.content.timezone,
            },
          }
        : {}),
      viewId,
    });
    const selected = draft.content.seasons.find((s) => s.id === draft.selectedSeasonId);
    return {
      type: 'modal',
      callback_id: 'yeti_setup_submit',
      private_metadata: JSON.stringify({ id: draft._id, version: draft.version }),
      notify_on_close: true,
      title: plainText('Scoring preview'),
      close: plainText('Cancel'),
      blocks: [
        sectionBlock(
          `*${selected?.label}* · ${displayWorkoutDate(selected?.startDate)} → ${displayWorkoutDate(selected?.endDate)}\nCalculating the impact of these temperature ranges and points… This view updates automatically.`,
        ),
      ],
    };
  },
  backend: adminConfiguration,
  tenantSlack,
  operations,
});
registerInstallationHandlers(app, database.db, appId);

try {
  await app.start(port);
  dispatcher.start();
  stopSummaries = summaries.start();
  stopSourceResults = startSummaryWorker(sourceResults.runOnce, () =>
    app.logger.error('Capture source result pending.'),
  );
  stopManualLinkRefresh = startSummaryWorker(manualLinkRefresh.runOnce, () =>
    app.logger.info('Linked F3 Nation App facts retained; refresh pending.'),
  );
  stopNationEdits = startSummaryWorker(nationEdits.runOnce, () =>
    app.logger.info('F3 Nation App edit retained for recovery.'),
  );
  stopBackfill = startSummaryWorker(seasonBackfill.runOnce, () =>
    app.logger.info('Season backfill retained for recovery.'),
  );
  stopIngestion = startSummaryWorker(automaticIngestion.runOnce, () =>
    app.logger.error('Automatic capture retry pending.'),
  );
  stopPrivateReceipts = startSummaryWorker(privateReceipts.runOnce, () =>
    app.logger.info('Private save receipt retained for recovery.'),
  );
  stopScheduledReports = startSummaryWorker(
    async () => {
      await reportAutomationEngine.tick();
    },
    () => app.logger.info('Scheduled reports retained; dispatch retry pending.'),
  );
  runtimeHealth.started();
  app.logger.info('Yeti Man Bolt HTTP starter is running.');
} catch {
  await stopApp().catch(() => {});
  app.logger.error('APP_START_FAILED: verify deployment port and database access.');
  process.exitCode = 1;
}
