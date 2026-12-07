import { App, ExpressReceiver } from '@slack/bolt';
import { defaultCallbackFailure } from '@slack/oauth';
import { WebClient } from '@slack/web-api';
import { config } from 'dotenv';
import { createDevConfigurationSeed, loadDevSeed } from './dev/configuration-seed.ts';
import { createDraftRepository, provisionDraftIndexes } from './modules/entry-capture/drafts.ts';
import { createManualCapture } from './modules/entry-capture/manual-command.ts';
import { registerManualCapture } from './modules/entry-capture/manual-runtime.ts';
import { provisionMessageViewIndexes } from './modules/entry-capture/message-views.ts';
import {
  createPrivateReceiptDelivery,
  createPrivateReceiptRepository,
} from './modules/entry-capture/private-receipts.ts';
import { startSummaryWorker } from './modules/entry-capture/summary-delivery.ts';
import { createSummaryRuntime } from './modules/entry-capture/summary-runtime.ts';
import { createAdminConfiguration } from './modules/entry-ledger/admin-configuration.ts';
import { createEntryProvider } from './modules/entry-ledger/entries.ts';
import { provisionEntryIndexes } from './modules/entry-ledger/indexes.ts';
import { createGenerationPublication } from './modules/entry-ledger/publish-generation.ts';
import { createLedgerReportReads } from './modules/entry-ledger/report-reads.ts';
import { provisionScoreGenerationIndexes } from './modules/entry-ledger/score-generations.ts';
import {
  createScoringActivationJobs,
  provisionScoringActivationJobIndexes,
} from './modules/entry-ledger/scoring-activation-jobs.ts';
import {
  registerScoringHomeRuntime,
  scoringAdminHomeBlocks,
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
  seasonTransitionNotice,
} from './modules/entry-ledger/season-home.ts';
import { provisionSeasonIndexes } from './modules/entry-ledger/season-repository.ts';
import {
  createSeasonProvider,
  registerSeasonAdminPanel,
  type SeasonAdminPanel,
} from './modules/entry-ledger/seasons.ts';
import { createSlackReportLabelLookup } from './modules/reporting/labels.ts';
import { createReportSnapshots, provisionReportIndexes } from './modules/reporting/snapshots.ts';
import {
  adminSettingsHomeBlocks,
  registerAdminSettingsRuntime,
} from './modules/workspace-foundation/admin-home.ts';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from './modules/workspace-foundation/admin-settings.ts';
import {
  createConfigurationProvider,
  provisionConfigurationIndexes,
} from './modules/workspace-foundation/configuration.ts';
import { registerConfigurationRuntime } from './modules/workspace-foundation/configuration-runtime.ts';
import type { WorkspaceContext } from './modules/workspace-foundation/context.ts';
import { createWorkspaceContextProvider } from './modules/workspace-foundation/context.ts';
import {
  connectDatabase,
  databaseMode,
  requireProductionDatabase,
} from './modules/workspace-foundation/database.ts';
import {
  createOperationDispatcher,
  type HandlerResult,
} from './modules/workspace-foundation/dispatcher.ts';
import { createF3NationClient } from './modules/workspace-foundation/f3-nation/client.ts';
import { createF3Directory } from './modules/workspace-foundation/f3-nation/directory.ts';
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
import { requireMember } from './modules/workspace-foundation/members.ts';
import type { Operation } from './modules/workspace-foundation/operations.ts';
import {
  createOperationRepository,
  provisionOperationIndexes,
} from './modules/workspace-foundation/operations.ts';
import { provisionScoringProposalIndexes } from './modules/workspace-foundation/scoring-policies.ts';
import { setupHome } from './modules/workspace-foundation/setup-home.ts';
import { createTenantSlackClients } from './modules/workspace-foundation/tenant-slack.ts';
import { createTokenCipher } from './modules/workspace-foundation/token-crypto.ts';
import { readRuntimeConfig } from './shared/runtime-config.ts';
import { plainTextSections } from './shared/slack-blocks.ts';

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
  f3NationBaseUrl,
  f3NationAppKey,
} = readRuntimeConfig(process.env);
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
  await provisionAdminSettingsIndexes(database.db);
  await provisionScoringProposalIndexes(database.db);
  await provisionScoringPreviewIndexes(database.db);
  await provisionScoringPreviewJobIndexes(database.db);
  await provisionScoringActivationJobIndexes(database.db);
  await provisionReportIndexes(database.db);
  await provisionEntryIndexes(database.db);
  await provisionScoreGenerationIndexes(database.db);
  await provisionMessageViewIndexes(database.db);
  await provisionDraftIndexes(database.db);
} catch (error) {
  await database.close();
  throw error;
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
const f3Directory = createF3Directory(
  createF3NationClient({ baseUrl: f3NationBaseUrl, apiKey: f3NationAppKey }),
);
const configuration = createConfigurationProvider(
  database.db,
  workspaceContexts,
  () => new Date(),
  f3Directory,
);
configuration.registerSetupCheck(seasons.rawSeasonReadiness);
seasons.registerConfigurationReader(configuration.rawConfiguration);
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
const router = createSlackIngressRouter(database.db, signingSecret);

const receiver = new ExpressReceiver({
  signingSecret,
  processBeforeResponse: true,
  clientId,
  clientSecret,
  scopes: [...BOT_SCOPES],
  installationStore,
  router,
  installerOptions: {
    authVersion: 'v2',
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
receiver.router.get('/health/live', (_request, response) => response.sendStatus(200));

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
});
export const activationJobs = createScoringActivationJobs({
  db: database.db,
  appId,
  contexts: workspaceContexts,
  operations,
  previews: scoring,
  recalculations,
  publication: generationPublication,
  publishOutcome: publishAdminOutcome,
});
seasons.registerUnlockCatchup(async (context, season, session, reason, key) => {
  const operation = await recalculations.startUnlockCatchup(context, season, session, reason, key);
  await activationJobs.enqueueOperation(context, operation, session);
  return operation._id;
});
async function adminPanelBlocks(context: WorkspaceContext) {
  const [adminNotice, catalog, seasonRequest, scoringNotice, activationNotice] = await Promise.all([
    settings.latestOutcome(context),
    seasons.listSeasons(context),
    seasons.latestSeasonLockRequest(context),
    scoringJobs.latestOutcome(context),
    activationJobs.latestOutcome(context),
  ]);
  const seasonNotice =
    seasonRequest?.status === 'failed'
      ? seasonTransitionNotice(new Error(seasonRequest.outcome))
      : seasonRequest?.outcome;
  return [
    ...adminSettingsHomeBlocks(),
    ...(adminNotice ? plainTextSections(adminNotice) : []),
    ...seasonAdminHomeBlocks(catalog),
    ...(seasonNotice ? plainTextSections(seasonNotice) : []),
    ...scoringAdminHomeBlocks(),
    ...(scoringNotice ? plainTextSections(scoringNotice) : []),
    ...(activationNotice ? plainTextSections(activationNotice) : []),
  ];
}
async function publishAdminOutcome(context: WorkspaceContext, notice: string) {
  let isAdmin = true;
  try {
    await workspaceContexts.requireAdmin(context);
  } catch {
    isAdmin = false;
  }
  await app.client.views.publish({
    token: await tenantSlack.token(context.teamId),
    user_id: context.actorUserId,
    view: setupHome(
      await configuration.getSetupStatus(context),
      isAdmin,
      notice,
      undefined,
      isAdmin ? await adminPanelBlocks(context) : [],
    ),
  });
}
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
  activation: activationJobs,
  publishOutcome: publishAdminOutcome,
});

export const reportSnapshots = createReportSnapshots({
  db: database.db,
  lookupLabels: createSlackReportLabelLookup(tenantSlack.channels),
  ledger: createLedgerReportReads({
    db: database.db,
    client: database.client,
    async authorize(context) {
      await requireMember(
        context,
        context.actorUserId,
        await tenantSlack.channels(context),
        workspaceContexts.assertActive,
      );
    },
    readConfigured: configuration.readConfigured,
  }),
});

export const entries = createEntryProvider({
  db: database.db,
  client: database.client,
  foundation: {
    assertActive: workspaceContexts.assertActive,
    fenceActive: workspaceContexts.fenceActive,
    assertConfigured: configuration.assertConfigured,
    readConfigured: configuration.readConfigured,
  },
  slack: tenantSlack.channels,
});

export const summaries = createSummaryRuntime({
  db: database.db,
  app,
  appId,
  contexts: workspaceContexts,
  installations: installationStore,
  operations,
  entries,
});
let stopSummaries: (() => void) | undefined;
let stopPrivateReceipts: (() => void) | undefined;

const drafts = createDraftRepository(database.db, database.client);
export const manualCapture = createManualCapture({
  drafts,
  configuration,
  entries,
  assertActive: workspaceContexts.assertActive,
  enqueue: operations.enqueue,
  entryLink: summaries.delivery.currentLink,
});
// Remote message outcomes are owned by the durable receipt worker, not SDK retries.
const privateReceiptSlack = new WebClient(undefined, {
  slackApiUrl,
  timeout: 10_000,
  retryConfig: { retries: 0 },
  rejectRateLimitedCalls: true,
});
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
operationHandlers['manual-entry-save'] = registerManualCapture({
  app,
  appId,
  capture: manualCapture,
  drafts,
  contexts: workspaceContexts,
  configuration,
  tenantSlack,
  summaries,
});

export async function stopApp(): Promise<void> {
  await pendingDevelopmentSeed;
  stopSummaries?.();
  stopPrivateReceipts?.();
  dispatcher.stop();
  try {
    await app.stop();
  } finally {
    await database?.close();
  }
}

process.once('SIGTERM', () => {
  void stopApp().catch((error: unknown) => app.logger.error('Failed to stop the app.', error));
});

const adminConfiguration = createAdminConfiguration(
  database.db,
  workspaceContexts,
  configuration,
  seasons,
);
if (devSeed) {
  developmentSeeder = createDevConfigurationSeed({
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
  directory: f3Directory,
  app,
  appId,
  db: database.db,
  contexts: workspaceContexts,
  configuration,
  adminPanels: adminPanelBlocks,
  backend: adminConfiguration,
  tenantSlack,
  operations,
});
registerInstallationHandlers(app, database.db, appId);

try {
  await app.start(port);
  dispatcher.start();
  stopSummaries = summaries.start();
  stopPrivateReceipts = startSummaryWorker(privateReceipts.runOnce, () =>
    app.logger.info('Private save receipt retained for recovery.'),
  );
  app.logger.info('Yeti Man Bolt HTTP starter is running.');
} catch (error) {
  await database?.close();
  app.logger.error('Failed to start the Bolt HTTP starter.', error);
  process.exitCode = 1;
}
