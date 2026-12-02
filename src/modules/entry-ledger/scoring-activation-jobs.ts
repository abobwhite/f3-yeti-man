import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import type { createGenerationPublication } from './publish-generation.ts';
import type { Recalculation } from './score-generations.ts';
import type { createScoringPreviewProvider } from './scoring-preview.ts';
import type { createScoringRecalculations } from './scoring-recalculations.ts';

const intentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('activate'),
    previewId: z.uuid(),
    reason: z.string().trim().min(1).max(500),
  }),
  z.object({ kind: z.literal('resume'), operationId: z.uuid() }),
]);
const requestSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  requestId: z.string().min(1).max(200),
  intent: intentSchema,
  operationId: z.uuid().optional(),
  notice: z.string().optional(),
  createdAt: z.date(),
});
export async function provisionScoringActivationJobIndexes(db: Db) {
  await db
    .collection('scoringActivationRequests')
    .createIndexes([{ key: { teamId: 1, regionId: 1, requestId: 1 }, unique: true }]);
}
export function nextScoringCheckpoint(status: Recalculation['status']) {
  if (status === 'staging') return 'stage';
  if (status === 'staged' || status === 'publishing') return 'publish';
  return status === 'completed' ? 'complete' : 'review';
}
export function retryableScoringFailure(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return /ADMIN_TRANSACTION_RETRY_EXHAUSTED|temporarily|WriteConflict/.test(message);
}
/** Each successful checkpoint gets a fresh job; a large season cannot exhaust the job retry budget. */
export function createScoringActivationJobs(options: {
  db: Db;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  operations: Pick<ReturnType<typeof createOperationRepository>, 'enqueue'>;
  previews: ReturnType<typeof createScoringPreviewProvider>;
  recalculations: ReturnType<typeof createScoringRecalculations>;
  publication: ReturnType<typeof createGenerationPublication>;
  publishOutcome(c: WorkspaceContext, notice: string): Promise<void>;
}) {
  const { contexts, recalculations } = options;
  const requests = options.db.collection<z.infer<typeof requestSchema>>(
    'scoringActivationRequests',
  );
  async function enqueueOperation(c: WorkspaceContext, op: Recalculation, session: ClientSession) {
    const requestId = `advance:${op._id}:${op.version}:${c.actorUserId}`;
    const value = requestSchema.parse({
      _id: randomUUID(),
      teamId: c.teamId,
      regionId: c.regionId,
      actorUserId: c.actorUserId,
      requestId,
      intent: { kind: 'resume', operationId: op._id },
      operationId: op._id,
      createdAt: new Date(),
    });
    const existing = await requests.findOne(
      { teamId: c.teamId, regionId: c.regionId, requestId },
      { session },
    );
    const record = existing ? requestSchema.parse(existing) : value;
    if (!existing) await requests.insertOne(record, { session });
    await options.operations.enqueue(
      c,
      {
        operationKey: `scoring-activate:${record._id}`,
        type: 'scoring-activation',
        payloadRef: record._id,
      },
      session,
    );
  }
  async function queue(
    c: WorkspaceContext,
    requestId: string,
    intent: z.infer<typeof intentSchema>,
  ) {
    const value = requestSchema.parse({
      _id: randomUUID(),
      teamId: c.teamId,
      regionId: c.regionId,
      actorUserId: c.actorUserId,
      requestId,
      intent,
      createdAt: new Date(),
    });
    return contexts.withAdminCommit(c, async (session) => {
      await contexts.requireAdmin(c, session);
      const existing = await requests.findOne(
        { teamId: c.teamId, regionId: c.regionId, requestId },
        { session },
      );
      if (existing) {
        const parsed = requestSchema.parse(existing);
        if (
          parsed.actorUserId !== c.actorUserId ||
          JSON.stringify(parsed.intent) !== JSON.stringify(value.intent)
        )
          throw new Error('SCORING_REQUEST_CONFLICT');
        return parsed;
      }
      await requests.insertOne(value, { session });
      await options.operations.enqueue(
        c,
        {
          operationKey: `scoring-activate:${value._id}`,
          type: 'scoring-activation',
          payloadRef: value._id,
        },
        session,
      );
      return value;
    });
  }
  return {
    enqueueOperation,
    queueActivation(
      c: WorkspaceContext,
      input: { requestId: string; previewId: string; reason: string },
    ) {
      return queue(c, input.requestId, {
        kind: 'activate',
        previewId: input.previewId,
        reason: input.reason,
      });
    },
    queueResume(c: WorkspaceContext, input: { requestId: string; operationId: string }) {
      return queue(c, input.requestId, { kind: 'resume', operationId: input.operationId });
    },
    latestOperation: recalculations.latest,
    async latestOutcome(c: WorkspaceContext) {
      await contexts.requireAdmin(c);
      const raw = await requests.findOne(
        { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId },
        { sort: { createdAt: -1, _id: -1 } },
      );
      return raw ? requestSchema.parse(raw).notice : undefined;
    },
    async worker(job: Operation): Promise<HandlerResult> {
      try {
        const raw = await requests.findOne({
          _id: job.payloadRef,
          teamId: job.teamId,
          regionId: job.regionId,
        });
        if (!raw) return { status: 'failed', resultCode: 'SCORING_REQUEST_NOT_FOUND' };
        const request = requestSchema.parse(raw);
        let op: Recalculation;
        {
          if (job.operationKey !== `scoring-activate:${request._id}`)
            throw new Error('SCORING_REQUEST_CONFLICT');
          const c = await contexts.resolveWorkspaceContext({
            teamId: job.teamId,
            actorUserId: request.actorUserId,
            appId: options.appId,
          });
          if (c.regionId !== job.regionId) throw new Error('NOT_FOUND_OR_FORBIDDEN');
          if (request.operationId) op = await recalculations.get(c, request.operationId);
          else {
            if (request.intent.kind === 'activate') {
              await options.previews.review(
                c,
                request.intent.previewId,
                `activate-review:${request._id}`,
              );
              op = await recalculations.start(
                c,
                request.intent.previewId,
                request.intent.reason,
                `activation:${request._id}`,
              );
            } else {
              const current = await recalculations.get(c, request.intent.operationId);
              op =
                current.status === 'error' ? await recalculations.resume(c, current._id) : current;
            }
            await requests.updateOne(
              { _id: request._id, teamId: c.teamId, regionId: c.regionId },
              { $set: { operationId: op._id } },
            );
          }
          if (nextScoringCheckpoint(op.status) === 'stage')
            op = await recalculations.stageNext(c, op._id);
          else if (nextScoringCheckpoint(op.status) === 'publish')
            op = await options.publication.publishNext(c, op._id);
          if (op.status === 'error')
            return {
              status: 'failed',
              resultCode: 'RECALCULATION_RESUME_REQUIRED',
              resultRef: op._id,
            };
          if (op.status !== 'completed')
            await contexts.withAdminCommit(c, (session) => enqueueOperation(c, op, session));
          // Home is refreshed only on completion; summaries use the publication outbox.
          if (op.status === 'completed') {
            try {
              await options.publishOutcome(
                c,
                'Scoring update completed. Reopen saved forms for a fresh policy review before saving.',
              );
            } catch {
              // Home delivery is independent of the committed operation; reopening reads its durable status.
            }
          }
          return {
            status: 'succeeded',
            resultCode:
              op.status === 'completed' ? 'SCORING_UPDATE_COMPLETE' : 'SCORING_CHECKPOINT_COMPLETE',
            resultRef: op._id,
          };
        }
      } catch (error) {
        await requests.updateOne(
          { _id: job.payloadRef, teamId: job.teamId, regionId: job.regionId },
          {
            $set: {
              notice:
                'Scoring update could not complete. Reopen scoring configuration to review progress and retry. Existing fences remain until completion.',
            },
          },
        );
        if (retryableScoringFailure(error))
          return { status: 'pending', resultCode: 'SCORING_CHECKPOINT_RETRY', retryAfterMs: 1000 };
        return { status: 'failed', resultCode: 'SCORING_UPDATE_REQUIRES_REVIEW' };
      }
    },
  };
}
