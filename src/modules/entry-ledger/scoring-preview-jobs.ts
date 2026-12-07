import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { scoringBandSchema, validateScoringBands } from '../../shared/scoring-bands.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import type { createScoringPreviewProvider } from './scoring-preview.ts';
import { createScoringPreviewRepository } from './scoring-preview-repository.ts';
import { seasonInputSchema } from './season-repository.ts';

export function currentScoringPreviewNotice(
  input: {
    createdAt: Date;
    status: 'pending' | 'succeeded' | 'failed';
    supersededAt?: Date;
    preview?: { status: 'proposed' | 'reviewed' | 'cancelled'; expiresAt: Date };
  },
  now: Date,
): boolean {
  if (input.supersededAt && input.createdAt <= input.supersededAt) return false;
  return (
    input.status !== 'succeeded' ||
    !!(input.preview && input.preview.status !== 'cancelled' && input.preview.expiresAt > now)
  );
}

const intentSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('propose'),
    seasonEdit: seasonInputSchema.optional(),
    seasonId: z.uuid().optional(),
    editorDraftId: z.uuid().optional(),
    editorDraftVersion: z.number().int().positive().optional(),
    revision: z.number().int().positive(),
    bands: z.array(scoringBandSchema).min(1),
  }),
  z.object({ kind: z.literal('review'), previewId: z.uuid() }),
]);
const requestSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  requestId: z.string().min(1).max(200),
  intent: intentSchema,
  viewId: z.string().optional(),
  status: z.enum(['pending', 'succeeded', 'failed']),
  createdAt: z.date(),
  notice: z.string().max(500).optional(),
  resultRef: z.uuid().optional(),
});
type Request = z.infer<typeof requestSchema>;
export async function provisionScoringPreviewJobIndexes(db: Db) {
  await db
    .collection('scoringPreviewRequests')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, actorUserId: 1, requestId: 1 }, unique: true },
      { key: { teamId: 1, regionId: 1, actorUserId: 1, createdAt: -1 } },
    ]);
}
function failureNotice(error: unknown): string | undefined {
  const code = error instanceof Error ? error.message : '';
  if (error instanceof RangeError || error instanceof z.ZodError)
    return 'Scoring preview could not complete because the proposed points or totals are invalid. Reopen scoring configuration to correct them. Applied scores have not changed.';
  if (
    /^(CONFIGURATION_REVISION_CONFLICT|SCORING_PREVIEW_|SETUP_REQUIRED|NOT_FOUND_OR_FORBIDDEN|SEASON_|LEGACY_SCORING_)/.test(
      code,
    )
  )
    return 'Scoring configuration, entries, seasons or admin access changed. Reopen scoring configuration for a fresh preview. Applied scores have not changed.';
  return undefined;
}
export function createScoringPreviewJobs(options: {
  db: Db;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  operations: Pick<ReturnType<typeof createOperationRepository>, 'enqueue'>;
  scoring: ReturnType<typeof createScoringPreviewProvider>;
  latestOperationUpdatedAt?(context: WorkspaceContext): Promise<Date | undefined>;
  presentPreview?(
    context: WorkspaceContext,
    viewId: string,
    previewId?: string,
    error?: string,
    editorDraftId?: string,
  ): Promise<void>;
  publishOutcome(context: WorkspaceContext, notice: string): Promise<void>;
}) {
  const { contexts, scoring } = options;
  const previews = createScoringPreviewRepository(options.db);
  const requests = options.db.collection<Request>('scoringPreviewRequests');
  const scope = (c: WorkspaceContext) => ({
    teamId: c.teamId,
    regionId: c.regionId,
    actorUserId: c.actorUserId,
  });
  async function visible(c: WorkspaceContext, record: Request) {
    const supersededAt = await options.latestOperationUpdatedAt?.(c);
    const preview =
      record.status === 'succeeded' && record.resultRef
        ? await previews.noticeState(c, record.resultRef)
        : undefined;
    return currentScoringPreviewNotice({ ...record, supersededAt, preview }, new Date());
  }
  async function queue(
    c: WorkspaceContext,
    requestId: string,
    intent: z.infer<typeof intentSchema>,
    viewId?: string,
  ) {
    const fields = {
      requestId: requestSchema.shape.requestId.parse(requestId),
      intent: intentSchema.parse(intent),
    };
    return contexts.withAdminCommit(c, async (session) => {
      const existing = await requests.findOne(
        { ...scope(c), requestId: fields.requestId },
        { session },
      );
      if (existing) {
        const parsed = requestSchema.parse(existing);
        if (JSON.stringify(parsed.intent) !== JSON.stringify(fields.intent))
          throw new Error('SCORING_REQUEST_CONFLICT');
        return parsed;
      }
      const record = requestSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        ...fields,
        ...(viewId ? { viewId } : {}),
        status: 'pending',
        createdAt: new Date(),
      });
      await requests.insertOne(record, { session });
      await options.operations.enqueue(
        c,
        {
          operationKey: `scoring-preview:${record._id}`,
          type: 'scoring-preview',
          payloadRef: record._id,
        },
        session,
      );
      return record;
    });
  }
  return {
    queueProposal(
      c: WorkspaceContext,
      input: {
        requestId: string;
        revision: number;
        bands: unknown;
        seasonId?: string;
        editorDraftId?: string;
        editorDraftVersion?: number;
        seasonEdit?: unknown;
        viewId?: string;
      },
    ) {
      return queue(
        c,
        input.requestId,
        {
          kind: 'propose',
          ...(input.seasonEdit ? { seasonEdit: seasonInputSchema.parse(input.seasonEdit) } : {}),
          ...(input.seasonId ? { seasonId: input.seasonId } : {}),
          ...(input.editorDraftId
            ? { editorDraftId: input.editorDraftId, editorDraftVersion: input.editorDraftVersion }
            : {}),
          revision: input.revision,
          bands: [...validateScoringBands(input.bands)],
        },
        input.viewId,
      );
    },
    queueReview(c: WorkspaceContext, input: { requestId: string; previewId: string }) {
      return queue(c, input.requestId, { kind: 'review', previewId: input.previewId });
    },
    async latestOutcome(c: WorkspaceContext) {
      await contexts.requireAdmin(c);
      const raw = await requests.findOne(scope(c), { sort: { createdAt: -1, _id: -1 } });
      if (!raw) return undefined;
      const record = requestSchema.parse(raw);
      if (!(await visible(c, record))) return undefined;
      if (record.status !== 'pending') return record.notice;
      const rawJob = await options.db.collection('operationalJobs').findOne(
        {
          teamId: c.teamId,
          regionId: c.regionId,
          operationKey: `scoring-preview:${record._id}`,
        },
        { projection: { status: 1 } },
      );
      const status = rawJob
        ? z
            .object({
              status: z.enum(['pending', 'leased', 'sending', 'succeeded', 'failed', 'uncertain']),
            })
            .parse(rawJob).status
        : 'missing';
      if (['failed', 'uncertain', 'succeeded', 'missing'].includes(status))
        return 'Scoring request did not complete. Reopen scoring configuration to review current settings and start a fresh request. Applied scores have not changed.';
      return 'Scoring request is pending. Reopen Home for its outcome.';
    },
    async worker(job: Operation): Promise<HandlerResult> {
      try {
        const raw = await requests.findOne({
          _id: job.payloadRef,
          teamId: job.teamId,
          regionId: job.regionId,
        });
        if (!raw) return { status: 'failed', resultCode: 'SCORING_REQUEST_NOT_FOUND' };
        let record = requestSchema.parse(raw);
        if (record.viewId && Date.now() - record.createdAt.getTime() < 750)
          return { status: 'pending', resultCode: 'WAIT_FOR_MODAL_ACK', retryAfterMs: 750 };
        if (job.operationKey !== `scoring-preview:${record._id}`)
          return { status: 'failed', resultCode: 'SCORING_REQUEST_CONFLICT' };
        const c = await contexts.resolveWorkspaceContext({
          teamId: job.teamId,
          actorUserId: record.actorUserId,
          appId: options.appId,
        });
        if (c.regionId !== job.regionId)
          return { status: 'failed', resultCode: 'SCORING_REQUEST_FORBIDDEN' };
        if (record.status === 'pending') {
          try {
            const preview =
              record.intent.kind === 'propose'
                ? await scoring.propose(
                    c,
                    record.intent.bands,
                    record.intent.revision,
                    job.operationKey,
                    record.intent.seasonId,
                    record.intent.editorDraftId,
                    record.intent.editorDraftVersion,
                    record.intent.seasonEdit,
                  )
                : await scoring.review(c, record.intent.previewId, job.operationKey);
            record = {
              ...record,
              status: 'succeeded',
              resultRef: preview._id,
              notice:
                record.intent.kind === 'propose'
                  ? 'Scoring preview is ready. Open latest scoring preview to review it. Applied policies and entry scores have not changed.'
                  : 'Scoring proposal retained for the scoring-update workflow. Applied policies and entry scores have not changed.',
            };
          } catch (error) {
            const notice = failureNotice(error);
            if (!notice) throw error;
            record = { ...record, status: 'failed', notice };
          }
          await requests.updateOne(
            { ...scope(c), _id: record._id, status: 'pending' },
            {
              $set: {
                status: record.status,
                notice: record.notice,
                ...(record.resultRef ? { resultRef: record.resultRef } : {}),
              },
            },
          );
        }
        await contexts.requireAdmin(c);
        if (record.viewId && options.presentPreview) {
          try {
            await options.presentPreview(
              c,
              record.viewId,
              record.status === 'succeeded' ? record.resultRef : undefined,
              record.status === 'failed' ? record.notice : undefined,
              record.intent.kind === 'propose' ? record.intent.editorDraftId : undefined,
            );
          } catch {
            /* Reopening the selected season recovers the durable preview. */
          }
        }
        if (!record.viewId)
          await options.publishOutcome(
            c,
            (await visible(c, record))
              ? (record.notice ?? 'Scoring request completed. Reopen Home.')
              : 'This scoring request is no longer current. Check scoring configuration and update progress on Home.',
          );
        return {
          status: record.status === 'succeeded' ? 'succeeded' : 'failed',
          resultCode:
            record.status === 'succeeded' ? 'SCORING_REQUEST_COMPLETE' : 'SCORING_REQUIRES_REVIEW',
          ...(record.resultRef ? { resultRef: record.resultRef } : {}),
        };
      } catch {
        return { status: 'pending', resultCode: 'SCORING_REQUEST_RETRY', retryAfterMs: 1000 };
      }
    },
  };
}
export type ScoringPreviewJobs = ReturnType<typeof createScoringPreviewJobs>;
