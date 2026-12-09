import type { App } from '@slack/bolt';
import type { WebClient } from '@slack/web-api';
import type { Db } from 'mongodb';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import type { createEntryProvider } from '../entry-ledger/entries.ts';
import { createSummaryOutbox } from '../entry-ledger/summary-outbox.ts';
import type { createAutomaticReplyDispatcher } from '../workspace-foundation/automatic-replies.ts';
import {
  requirePublicLocalChannel,
  requirePublicLocalDestination,
} from '../workspace-foundation/channels.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import {
  type createWorkspaceContextProvider,
  isAutomationContext,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import {
  allowsAutomaticChannel,
  type NationBackblastRoute,
} from '../workspace-foundation/f3-nation/backblast-route.ts';
import type { createInstallationStore } from '../workspace-foundation/installations.ts';
import type { createOperationRepository } from '../workspace-foundation/operations.ts';
import { createMessageViews } from './message-views.ts';
import {
  AutomaticDeliveryDeferred,
  AutomaticDeliverySuppressed,
  createSummaryDelivery,
  startSummaryWorker,
} from './summary-delivery.ts';

export function createSummaryRuntime(options: {
  db: Db;
  app: App;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  installations: ReturnType<typeof createInstallationStore>;
  operations: ReturnType<typeof createOperationRepository>;
  entries: ReturnType<typeof createEntryProvider>;
  configuration?: Pick<
    ReturnType<typeof createConfigurationProvider>,
    'readIngestionConfiguration'
  >;
  automaticReplies?: ReturnType<typeof createAutomaticReplyDispatcher>;
  deliveryClient?(token: string): Pick<WebClient, 'chat' | 'users' | 'conversations'>;
}) {
  const outbox = createSummaryOutbox(options.db);
  const views = createMessageViews(options.db);
  async function token(teamId: string) {
    const installation = await options.installations.fetchInstallation({
      teamId,
      isEnterpriseInstall: false,
      enterpriseId: undefined,
    });
    if (!installation.bot?.token) throw new Error('INSTALLATION_UNAVAILABLE');
    return installation.bot.token;
  }
  async function initiate<T>(
    context: WorkspaceContext,
    channelId: string,
    send: () => Promise<T>,
    trustedBotUserId?: string,
    backblastRoute?: NationBackblastRoute,
    manualLink = false,
  ): Promise<T> {
    if (!isAutomationContext(context)) return send();
    let initiated = false;
    try {
      if (!options.configuration || !options.automaticReplies)
        throw new AutomaticDeliverySuppressed();
      const config = await options.configuration.readIngestionConfiguration(context);
      if (!manualLink && trustedBotUserId !== config.trustedF3BotUserId)
        throw new AutomaticDeliverySuppressed();
      if (!allowsAutomaticChannel(config, channelId, backblastRoute))
        throw new AutomaticDeliverySuppressed();
      const result = await options.automaticReplies.dispatch(context, config.revision, () => {
        initiated = true;
        return send();
      });
      if (result.status === 'suppressed') throw new AutomaticDeliverySuppressed();
      return result.response;
    } catch (error) {
      if (
        !initiated &&
        error instanceof MongoServerError &&
        (error.code === 112 || error.hasErrorLabel('TransientTransactionError'))
      )
        throw new AutomaticDeliveryDeferred();
      if (error instanceof Error && error.message === 'AUTOMATIC_REPLY_OUTCOME_UNCERTAIN')
        throw error;
      if (typeof error === 'object' && error !== null && 'retryAfter' in error) throw error;
      throw new AutomaticDeliverySuppressed();
    }
  }
  const delivery = createSummaryDelivery({
    views,
    outbox,
    deferSlot: (context, until) => options.operations.deferDeliverySlot(context, until),
    loadState: options.entries.getSummaryState,
    authorizeDestination: async (context, channelId, purpose) => {
      const botToken = await token(context.teamId);
      const web = isAutomationContext(context)
        ? (options.deliveryClient?.(botToken) ?? options.app.client)
        : options.app.client;
      const client = {
        users: {
          info: (args: { user: string }) => web.users.info({ ...args, token: botToken }),
        },
        conversations: {
          info: (args: { channel: string }) => web.conversations.info({ ...args, token: botToken }),
          members: (args: { channel: string; cursor?: string; limit?: number }) =>
            web.conversations.members({ ...args, token: botToken }),
        },
      };
      if (purpose === 'previous' || isAutomationContext(context)) {
        await requirePublicLocalChannel(context, channelId, client, options.contexts.assertActive);
        return;
      }
      await requirePublicLocalDestination(
        context,
        channelId,
        context.actorUserId,
        client,
        options.contexts.assertActive,
      );
    },
    reserveSlot: (context, now) => options.operations.reserveDeliverySlot(context, now, 1100),
    slack: async (context, state) => {
      const botToken = await token(context.teamId);
      const web = isAutomationContext(context)
        ? (options.deliveryClient?.(botToken) ?? options.app.client)
        : options.app.client;
      return {
        async post(channelId, message, threadTs) {
          const result = await initiate(
            context,
            channelId,
            () =>
              web.chat.postMessage({
                token: botToken,
                channel: channelId,
                ...(threadTs ? { thread_ts: threadTs } : {}),
                ...message,
                unfurl_links: false,
                unfurl_media: false,
              }),
            state?.entry.nationReference?.trustedBotUserId,
            state?.entry.nationReference?.backblastRoute,
            state?.entry.nationReference?.linkOrigin === 'manual',
          );
          if (!result.ok || result.channel !== channelId || !result.ts)
            throw new Error('SLACK_OUTCOME_UNKNOWN');
          return { channelId, messageTs: result.ts };
        },
        async update(reference, message) {
          const result = await initiate(
            context,
            reference.channelId,
            () =>
              web.chat.update({
                token: botToken,
                channel: reference.channelId,
                ts: reference.messageTs,
                ...message,
              }),
            state?.entry.nationReference?.trustedBotUserId,
            state?.entry.nationReference?.backblastRoute,
            state?.entry.nationReference?.linkOrigin === 'manual',
          );
          if (!result.ok) throw new Error('SLACK_OUTCOME_UNKNOWN');
        },
      };
    },
  });
  options.app.action('yeti_entry_details', async ({ ack, body }) => {
    await ack();
    try {
      if (!('actions' in body) || !body.team?.id || !('container' in body)) return;
      const action = z.object({ value: z.string() }).parse(body.actions[0]);
      const target = z
        .object({
          entryId: z.uuid(),
          revision: z.number().int().nonnegative(),
          expanded: z.boolean(),
        })
        .parse(JSON.parse(action.value));
      const origin = z
        .object({ type: z.literal('message'), channel_id: z.string(), message_ts: z.string() })
        .parse(body.container);
      const context = await options.contexts.resolveWorkspaceContext({
        teamId: body.team.id,
        actorUserId: body.user.id,
        appId: options.appId,
      });
      await delivery.requestDetails(
        context,
        target.entryId,
        { channelId: origin.channel_id, messageTs: origin.message_ts },
        target.revision,
        target.expanded,
      );
    } catch {
      options.app.logger.info(
        'Entry details require a current canonical message and authorized local member.',
      );
    }
  });
  return {
    delivery,
    async runOnce() {
      const refresh = await options.entries.nextPublicationRefresh();
      if (refresh) {
        const context = await options.contexts.resolveWorkspaceContext({
          teamId: refresh.teamId,
          actorUserId: refresh.actorUserId,
          appId: options.appId,
        });
        if (context.regionId !== refresh.regionId)
          throw new Error('SUMMARY_TENANT_MAPPING_CHANGED');
        await options.entries.queuePublicationRefresh(context, refresh);
      }
      const details = await views.nextDetails(new Date());
      if (details?.detailsActorUserId) {
        const context = await options.contexts.resolveWorkspaceContext({
          teamId: details.teamId,
          actorUserId: details.detailsActorUserId,
          appId: options.appId,
        });
        if (context.regionId !== details.regionId)
          throw new Error('SUMMARY_TENANT_MAPPING_CHANGED');
        await delivery.refreshDetails(context, details.entryId);
      }
      const next = await outbox.next();
      if (!next) return;
      const context = next.automatic
        ? await options.contexts.resolveAutomationContext(next.teamId)
        : await options.contexts.resolveWorkspaceContext({
            teamId: next.teamId,
            actorUserId: next.actorUserId,
            appId: options.appId,
          });
      if (context.regionId !== next.regionId) throw new Error('SUMMARY_TENANT_MAPPING_CHANGED');
      await delivery.deliver(context, next.operationKey);
    },
    start() {
      return startSummaryWorker(
        () => this.runOnce(),
        () => options.app.logger.error('Summary delivery pending.'),
      );
    },
  };
}
