import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { Operation, OperationReceipt } from '../workspace-foundation/operations.ts';
import { renderCompetitionReport } from './report-view.ts';
import type { CompetitionReports } from './reports.ts';

const intentSchema = z.object({
  _id: z.string(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  pageId: z.uuid(),
  channelId: z.string().regex(/^C[A-Z0-9]+$/),
  expiresAt: z.date(),
});
export function createReportSharing(options: {
  db: Db;
  reports: Pick<CompetitionReports, 'get'>;
  resolve(teamId: string, actorUserId: string): Promise<WorkspaceContext>;
  authorize(c: WorkspaceContext, channelId: string): Promise<unknown>;
  operations: {
    enqueue(
      c: WorkspaceContext,
      input: { operationKey: string; type: string; payloadRef: string },
      session?: ClientSession,
    ): Promise<OperationReceipt>;
    markSending(job: Operation): Promise<boolean>;
    reserveDeliverySlot(job: Operation, now: Date, spacingMs: number): Promise<number>;
    deferDeliverySlot(job: Operation, until: Date): Promise<void>;
  };
  post(
    c: WorkspaceContext,
    channelId: string,
    message: ReturnType<typeof renderCompetitionReport>,
  ): Promise<{ ts: string }>;
  now?: () => Date;
}) {
  const intents = options.db.collection<z.infer<typeof intentSchema>>('reportShareIntents');
  const now = options.now ?? (() => new Date());
  return {
    async request(c: WorkspaceContext, pageId: string) {
      const page = await options.reports.get(c, pageId, true);
      if (!page.shareable || !page.channelId) throw new Error('REPORT_SHARE_UNAVAILABLE');
      await options.authorize(c, page.channelId);
      const id = `${c.teamId}:${c.regionId}:${page.pageId}`;
      const intent = intentSchema.parse({
        _id: id,
        teamId: c.teamId,
        regionId: c.regionId,
        actorUserId: c.actorUserId,
        pageId,
        channelId: page.channelId,
        expiresAt: new Date(page.context.generatedAt.getTime() + 15 * 60000),
      });
      await intents.updateOne({ _id: id }, { $setOnInsert: intent }, { upsert: true });
      return options.operations.enqueue(c, {
        operationKey: `report-share:${pageId}`,
        type: 'report-share',
        payloadRef: id,
      });
    },
    async deliver(job: Operation): Promise<HandlerResult> {
      let initiated = false;
      try {
        const raw = await intents.findOne({
          _id: job.payloadRef,
          teamId: job.teamId,
          regionId: job.regionId,
          expiresAt: { $gt: now() },
        });
        if (!raw) return { status: 'failed', resultCode: 'REPORT_REFRESH_REQUIRED' };
        const intent = intentSchema.parse(raw);
        const c = await options.resolve(job.teamId, intent.actorUserId);
        if (c.regionId !== job.regionId) throw new Error('REPORT_SHARE_UNAVAILABLE');
        const wait = await options.operations.reserveDeliverySlot(job, now(), 1100);
        if (wait > 0)
          return { status: 'pending', resultCode: 'REPORT_DELIVERY_WAIT', retryAfterMs: wait };
        await options.authorize(c, intent.channelId);
        const page = await options.reports.get(c, intent.pageId, true);
        if (!page.shareable || page.channelId !== intent.channelId)
          throw new Error('REPORT_SHARE_UNAVAILABLE');
        const message = renderCompetitionReport(page, true);
        if (!(await options.operations.markSending(job)))
          return { status: 'failed', resultCode: 'REPORT_LEASE_LOST' };
        initiated = true;
        const result = await options.post(c, intent.channelId, message);
        return { status: 'succeeded', resultCode: 'REPORT_SHARED', resultRef: result.ts };
      } catch (error) {
        // Only an explicit rate-limit response proves Slack did not accept the post.
        const seconds =
          typeof error === 'object' && error !== null && 'retryAfter' in error
            ? Number(error.retryAfter)
            : NaN;
        if (Number.isFinite(seconds) && seconds > 0) {
          const ms = Math.min(300000, Math.ceil(seconds * 1000));
          await options.operations.deferDeliverySlot(job, new Date(now().getTime() + ms));
          return { status: 'pending', resultCode: 'SLACK_RATE_LIMITED', retryAfterMs: ms };
        }
        return initiated
          ? { status: 'uncertain', resultCode: 'REPORT_POST_OUTCOME_UNKNOWN' }
          : { status: 'failed', resultCode: 'REPORT_REFRESH_OR_ACCESS_REQUIRED' };
      }
    },
  };
}
export function reportShareMessage(status: OperationReceipt['status']) {
  if (status === 'succeeded') return 'This report page was shared.';
  if (status === 'uncertain')
    return 'Slack did not confirm the post. Check the channel before sharing a new report; this request will not post again automatically.';
  if (status === 'failed')
    return 'This report could not be shared. Refresh and review it, and check your channel access before trying again.';
  return 'Sharing this reviewed page. Use Share to channel again to check its status; repeated clicks reuse the same request.';
}
