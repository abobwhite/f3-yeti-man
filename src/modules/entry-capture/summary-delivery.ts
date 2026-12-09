import type { SummaryJob } from '../entry-ledger/summary-outbox.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { createMessageViews, MessageReference } from './message-views.ts';
import { renderSummary, type SummaryState, savedConfirmation, summaryLink } from './summary.ts';

export class AutomaticDeliveryDeferred extends Error {
  readonly retryAfter = 1;
  constructor() {
    super('AUTOMATIC_DELIVERY_NOT_STARTED');
  }
}

export class AutomaticDeliverySuppressed extends Error {
  constructor() {
    super('AUTOMATIC_DELIVERY_SUPPRESSED');
  }
}

export interface SummarySlackClient {
  post(
    channelId: string,
    message: ReturnType<typeof renderSummary>,
    threadTs?: string,
  ): Promise<MessageReference>;
  update(
    reference: MessageReference,
    message: { text: string; blocks: ReturnType<typeof renderSummary>['blocks'] },
  ): Promise<void>;
}
export function retryDelay(error: unknown): number | null {
  const value =
    typeof error === 'object' && error !== null && 'retryAfter' in error
      ? Number(error.retryAfter)
      : NaN;
  return Number.isFinite(value) && value > 0 ? Math.min(300_000, Math.ceil(value * 1000)) : null;
}

export function createSummaryDelivery(options: {
  views: ReturnType<typeof createMessageViews>;
  outbox: {
    claim(context: WorkspaceContext, key: string, now: Date): Promise<SummaryJob | null>;
    deferUnattempted(
      context: WorkspaceContext,
      job: SummaryJob,
      now: Date,
      delay: number,
    ): Promise<void>;
    finish(
      context: WorkspaceContext,
      job: SummaryJob,
      status: SummaryJob['status'],
      now: Date,
      retryAfterMs?: number,
    ): Promise<void>;
  };
  loadState(context: WorkspaceContext, entryId: string): Promise<SummaryState>;
  authorizeDestination(
    context: WorkspaceContext,
    channelId: string,
    purpose: 'destination' | 'previous',
  ): Promise<void>;
  reserveSlot(context: WorkspaceContext, now: Date): Promise<number>;
  deferSlot(context: WorkspaceContext, until: Date): Promise<void>;
  slack(context: WorkspaceContext, state?: SummaryState): Promise<SummarySlackClient>;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  async function currentLink(context: WorkspaceContext, entryId: string) {
    const view = await options.views.get(context, entryId);
    const state = await options.loadState(context, entryId);
    return view?.status === 'idle' &&
      view.canonical &&
      view.version >= state.entry.version &&
      view.generationId === state.entry.generationId
      ? summaryLink(context.teamId, view.canonical.channelId, view.canonical.messageTs)
      : undefined;
  }
  return {
    currentLink,
    async requestDetails(
      context: WorkspaceContext,
      entryId: string,
      reference: MessageReference,
      revision: number,
      expanded: boolean,
    ) {
      const state = await options.loadState(context, entryId);
      if (state.channelId !== reference.channelId) throw new Error('SUMMARY_LOCATION_CHANGED');
      await options.authorizeDestination(context, reference.channelId, 'destination');
      return options.views.requestDetails(context, entryId, reference, revision, expanded);
    },
    async refreshDetails(context: WorkspaceContext, entryId: string) {
      const view = await options.views.claim(context, entryId, now());
      if (!view) return;
      let remoteStarted = false;
      let remoteConfirmed = false;
      let releaseStatus: 'idle' | 'uncertain' = 'idle';
      try {
        if (view.detailsRequested === undefined || !view.canonical) return;
        const wait = await options.reserveSlot(context, now());
        if (wait > 0) {
          await options.views.deferDetails(context, view, new Date(now().getTime() + wait));
          return;
        }
        const state = await options.loadState(context, entryId);
        if (state.channelId !== view.canonical.channelId) return;
        await options.authorizeDestination(context, state.channelId, 'destination');
        const client = await options.slack(context, state);
        if (!(await options.views.markSending(context, view, now()))) return;
        remoteStarted = true;
        await client.update(
          view.canonical,
          renderSummary(state, { expanded: view.detailsRequested, revision: view.detailsRevision }),
        );
        remoteConfirmed = true;
        await options.views.checkpoint(
          context,
          view,
          view.canonical,
          view.previous,
          state.entry.version,
          view.pendingRedirects,
          state.entry.generationId,
        );
        await options.views.finishDetails(context, view, view.detailsRequested);
      } catch (error) {
        if (
          error instanceof AutomaticDeliveryDeferred ||
          error instanceof AutomaticDeliverySuppressed
        )
          remoteStarted = false;
        const delay = retryDelay(error);
        // No takeover while a remote update is ambiguous. A late confirmed response can
        // release its own quarantined lease so pending work reloads the latest state.
        releaseStatus = remoteStarted && !remoteConfirmed && delay === null ? 'uncertain' : 'idle';
        if (delay !== null) await options.deferSlot(context, new Date(now().getTime() + delay));
        await options.views.deferDetails(
          context,
          view,
          new Date(now().getTime() + (delay ?? 1000)),
        );
        // Unknown remote outcomes retain the existing summary quarantine.
      } finally {
        await options.views.release(context, view, releaseStatus);
      }
    },
    async deliver(context: WorkspaceContext, operationKey: string) {
      const job = await options.outbox.claim(context, operationKey, now());
      if (!job) return;
      const view = await options.views.claim(context, job.entryId, now());
      if (!view) {
        await options.outbox.deferUnattempted(context, job, now(), 30_000);
        return;
      }
      let sending = false;
      try {
        const wait = await options.reserveSlot(context, now());
        if (wait > 0) {
          await options.outbox.deferUnattempted(context, job, now(), wait);
          return;
        }
        // Reload after acquiring serialization/rate-limit boundaries. Job revisions are hints only.
        const state = await options.loadState(context, job.entryId);
        await options.authorizeDestination(context, state.channelId, 'destination');
        const client = await options.slack(context, state);
        const message = renderSummary(state, {
          expanded: view.detailsExpanded,
          revision: view.detailsRevision,
        });
        if (!(await options.views.markSending(context, view, now()))) {
          await options.outbox.finish(context, job, 'pending', now());
          return;
        }
        sending = true;
        let canonical = view.canonical;
        const previous = [...view.previous];
        let pending = [...(view.pendingRedirects ?? view.previous)];
        if (canonical && canonical.channelId === state.channelId)
          await client.update(canonical, message);
        else {
          const old = canonical;
          canonical = await client.post(
            state.channelId,
            message,
            state.entry.nationReference?.source.channelId === state.channelId
              ? state.entry.nationReference.source.messageTs
              : undefined,
          );
          if (old) previous.push(old);
          // Persist the new canonical reference before refreshing any older locations.
          pending = [...previous];
          await options.views.checkpoint(
            context,
            view,
            canonical,
            previous,
            state.entry.version,
            pending,
            state.entry.generationId,
          );
        }
        // Canonical delivery is now known. Redirects are idempotent and cannot make it uncertain.
        sending = false;
        const link = summaryLink(context.teamId, canonical.channelId, canonical.messageTs);
        for (const reference of [...pending]) {
          await options.authorizeDestination(context, reference.channelId, 'previous');
          await client.update(reference, {
            text: `Entry moved. <${link}|View current entry>`,
            blocks: [],
          });
          pending = pending.filter(
            (item) =>
              item.channelId !== reference.channelId || item.messageTs !== reference.messageTs,
          );
          await options.views.checkpoint(
            context,
            view,
            canonical,
            previous,
            state.entry.version,
            pending,
            state.entry.generationId,
          );
        }
        await options.views.checkpoint(
          context,
          view,
          canonical,
          previous,
          state.entry.version,
          [],
          state.entry.generationId,
        );
        await options.views.release(context, view, 'idle');
        sending = false;
        await options.outbox.finish(context, job, 'succeeded', now());
      } catch (error) {
        if (error instanceof AutomaticDeliveryDeferred) {
          sending = false;
          await options.views.release(context, view, 'idle');
          await options.outbox.deferUnattempted(context, job, now(), 1000);
          return;
        }
        if (error instanceof AutomaticDeliverySuppressed) {
          sending = false;
          await options.views.release(context, view, 'idle');
          await options.outbox.finish(context, job, 'suppressed', now());
          return;
        }
        const delay = retryDelay(error);
        if (delay !== null) await options.deferSlot(context, new Date(now().getTime() + delay));
        const uncertain = sending && delay === null;
        await options.views.release(context, view, uncertain ? 'uncertain' : 'idle');
        sending = false;
        await options.outbox.finish(
          context,
          job,
          uncertain ? 'uncertain' : 'pending',
          now(),
          delay === null ? 1000 : delay + 1100,
        );
      } finally {
        if (!sending) await options.views.release(context, view, 'idle');
      }
    },
    async confirmation(context: WorkspaceContext, entryId: string) {
      try {
        return savedConfirmation(await currentLink(context, entryId));
      } catch {
        // The ledger receipt already committed; delivery/read failure cannot turn it into Save failed.
        return savedConfirmation();
      }
    },
  };
}

export function startSummaryWorker(runOnce: () => Promise<void>, onError: () => void) {
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    void runOnce()
      .catch(onError)
      .finally(() => {
        running = false;
      });
  }, 1000);
  return () => clearInterval(timer);
}
