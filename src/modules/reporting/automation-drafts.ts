import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { Operation } from '../workspace-foundation/operations.ts';
import { automationInputSchema } from './automation-rules.ts';
import { automationScope } from './automation-store.ts';

const draftInput = z
  .object({
    ...automationInputSchema.shape,
    name: z.string().max(80),
    localTime: z.string().max(20),
  })
  .partial();
export const automationDraftSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  automationId: z.uuid(),
  expectedVersion: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  input: draftInput,
  status: z.enum(['editing', 'queued', 'complete']),
  reviewed: z.boolean(),
  saveOperationKey: z.string().max(200).optional(),
  submittedAt: z.date().optional(),
  lastError: z.string().max(500).optional(),
  viewId: z.string().optional(),
  previewViewId: z.string().optional(),
  modalRootId: z.string().optional(),
  expiresAt: z.date().optional(),
  createdAt: z.date(),
});
export type AutomationDraft = z.infer<typeof automationDraftSchema>;
export function createAutomationDrafts(db: Db, now = () => new Date()) {
  const drafts = db.collection<AutomationDraft>('reportAutomationDrafts');
  const scope = (c: WorkspaceContext) => ({ ...automationScope(c), actorUserId: c.actorUserId });
  return {
    async preview(job: Pick<Operation, 'payloadRef' | 'teamId' | 'regionId'>) {
      const key = z
        .object({ id: z.uuid(), version: z.number().int().positive() })
        .parse(JSON.parse(job.payloadRef ?? ''));
      const row = await drafts.findOne({
        _id: key.id,
        version: key.version,
        teamId: job.teamId,
        regionId: job.regionId,
        status: 'editing',
        expiresAt: { $gt: now() },
      });
      if (!row) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      return automationDraftSchema.parse(row);
    },
    async result(c: WorkspaceContext, id: string, operationKey: string) {
      const row = await drafts.findOne({
        ...scope(c),
        _id: z.uuid().parse(id),
        saveOperationKey: operationKey,
      });
      if (!row) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      return automationDraftSchema.parse(row);
    },
    async queued(job: Pick<Operation, 'payloadRef' | 'teamId' | 'regionId'>) {
      const raw = await drafts.findOne({
        _id: job.payloadRef,
        teamId: job.teamId,
        regionId: job.regionId,
        status: { $in: ['queued', 'complete'] },
      });
      if (!raw) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      return automationDraftSchema.parse(raw);
    },
    async create(
      c: WorkspaceContext,
      input: AutomationDraft['input'],
      automationId: string = randomUUID(),
      expectedVersion = 0,
      viewId?: string,
      modalRootId?: string,
    ) {
      const draft = automationDraftSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        automationId,
        expectedVersion,
        input: JSON.parse(JSON.stringify(input)),
        version: 1,
        status: 'editing',
        reviewed: false,
        ...(viewId ? { viewId } : {}),
        ...(modalRootId ? { modalRootId } : {}),
        createdAt: now(),
        expiresAt: new Date(now().getTime() + 30 * 60000),
      });
      await drafts.insertOne(draft);
      return draft;
    },
    async get(
      c: WorkspaceContext,
      id: string,
      version?: number,
      status: AutomationDraft['status'] = 'editing',
    ) {
      const row = await drafts.findOne({
        ...scope(c),
        _id: z.uuid().parse(id),
        status,
        ...(version ? { version } : {}),
        expiresAt: { $gt: now() },
      });
      if (!row) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      return automationDraftSchema.parse(row);
    },
    async put(
      c: WorkspaceContext,
      before: AutomationDraft,
      patch: Partial<
        Pick<
          AutomationDraft,
          | 'input'
          | 'reviewed'
          | 'status'
          | 'previewViewId'
          | 'saveOperationKey'
          | 'submittedAt'
          | 'lastError'
        >
      >,
      session?: ClientSession,
    ) {
      const row = automationDraftSchema.parse({
        ...before,
        ...patch,
        input: JSON.parse(JSON.stringify(patch.input ?? before.input)),
        version: before.version + 1,
      });
      if (patch.input) delete row.lastError;
      // Accepted save payloads are durable; only abandoned editing state has a TTL.
      if (row.status !== 'editing') {
        delete row.expiresAt;
        delete row.lastError;
      } else if (before.status !== 'editing')
        row.expiresAt = new Date(now().getTime() + 30 * 60000);
      const result = await drafts.replaceOne(
        { ...scope(c), _id: before._id, version: before.version, status: before.status },
        row,
        { session },
      );
      if (!result.matchedCount) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      return row;
    },
    async discard(c: WorkspaceContext, id: string) {
      await drafts.deleteOne({ ...scope(c), _id: z.uuid().parse(id), status: 'editing' });
    },
    async discardModal(c: WorkspaceContext, viewId: string) {
      await drafts.deleteMany({ ...scope(c), modalRootId: viewId, status: 'editing' });
    },
  };
}
