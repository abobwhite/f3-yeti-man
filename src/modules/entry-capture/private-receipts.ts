import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { actionBlock, button, sectionBlock } from '../../shared/slack-blocks.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import type { EntryDraft } from './drafts.ts';
import { editorErrorMessage } from './editor.ts';

const receiptSchema = z.object({
  _id: z.string().min(1),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  draftId: z.uuid(),
  operationKey: z.string(),
  status: z.enum(['pending', 'leased', 'sending', 'delivered', 'uncertain']),
  availableAt: z.date(),
  createdAt: z.date(),
  leaseId: z.uuid().optional(),
  leaseUntil: z.date().optional(),
  channel: z
    .string()
    .regex(/^D[A-Z0-9]+$/)
    .optional(),
  ts: z
    .string()
    .regex(/^\d+\.\d+$/)
    .optional(),
  text: z.string().optional(),
  layoutVersion: z.literal(1).optional(),
});
export type PrivateReceipt = z.infer<typeof receiptSchema>;
export async function queuePrivateReceipt(
  db: Db,
  context: WorkspaceContext,
  draft: EntryDraft,
  session: ClientSession,
) {
  assertWorkspaceContext(context);
  if (!draft.operationKey) throw new Error('DRAFT_OPERATION_REQUIRED');
  await db.collection<PrivateReceipt>('entryPrivateReceipts').insertOne(
    receiptSchema.parse({
      _id: draft.operationKey,
      teamId: context.teamId,
      regionId: context.regionId,
      actorUserId: context.actorUserId,
      draftId: draft._id,
      operationKey: draft.operationKey,
      status: 'pending',
      availableAt: new Date(),
      createdAt: new Date(),
    }),
    { session },
  );
}
export type PrivateReceiptBlocks = (
  | ReturnType<typeof sectionBlock>
  | ReturnType<typeof actionBlock>
)[];
export function privateReceiptContent(
  draft: EntryDraft,
  confirmation?: { text: string },
): { text: string; blocks: PrivateReceiptBlocks; complete: boolean } | undefined {
  if (draft.status === 'saved' && confirmation)
    return {
      text: `Your entry is committed. ${confirmation.text}`,
      blocks: [],
      complete: !confirmation.text.includes('pending'),
    };
  if (draft.status === 'editing' && draft.errorCode) {
    const reason = editorErrorMessage(draft.errorCode, draft.entryId).split(/(?<=\.)\s+/)[0];
    const text = `Not saved. ${reason} Your inputs are kept.`;
    return {
      text: `${text} Resume draft to review and edit.`,
      blocks: [
        sectionBlock(text),
        actionBlock(button('Resume draft', 'yeti_entry_resume', draft._id)),
      ],
      complete: true,
    };
  }
  return undefined;
}
export function createPrivateReceiptRepository(db: Db) {
  const receipts = db.collection<PrivateReceipt>('entryPrivateReceipts');
  const scope = (c: WorkspaceContext, row: PrivateReceipt) => {
    assertWorkspaceContext(c);
    return { _id: row._id, teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  return {
    async defer(row: PrivateReceipt) {
      await receipts.updateOne(
        {
          _id: row._id,
          teamId: row.teamId,
          regionId: row.regionId,
          actorUserId: row.actorUserId,
          $or: [
            { status: 'pending' },
            { status: 'leased', leaseUntil: { $lte: new Date() } },
            { status: 'delivered', layoutVersion: { $ne: 1 }, availableAt: { $lte: new Date() } },
          ],
        },
        { $set: { status: 'pending', availableAt: new Date(Date.now() + 60_000) } },
      );
    },
    async next(now = new Date()) {
      // A lost response may have posted a message. Never automatically post a second copy.
      await receipts.updateMany(
        { status: 'sending', leaseUntil: { $lte: now } },
        { $set: { status: 'uncertain' } },
      );
      const raw = await receipts.findOne(
        {
          $or: [
            { status: 'pending', availableAt: { $lte: now } },
            { status: 'leased', leaseUntil: { $lte: now } },
            { status: 'delivered', layoutVersion: { $ne: 1 }, availableAt: { $lte: now } },
          ],
        },
        { sort: { availableAt: 1, createdAt: 1 } },
      );
      return raw ? receiptSchema.parse(raw) : null;
    },
    async claim(c: WorkspaceContext, row: PrivateReceipt, now = new Date()) {
      const raw = await receipts.findOneAndUpdate(
        {
          ...scope(c, row),
          $or: [
            { status: 'pending', availableAt: { $lte: now } },
            { status: 'leased', leaseUntil: { $lte: now } },
            { status: 'delivered', layoutVersion: { $ne: 1 }, availableAt: { $lte: now } },
          ],
        },
        {
          $set: {
            status: 'leased',
            leaseId: randomUUID(),
            leaseUntil: new Date(now.getTime() + 30_000),
          },
        },
        { returnDocument: 'after' },
      );
      return raw ? receiptSchema.parse(raw) : null;
    },
    async sending(c: WorkspaceContext, row: PrivateReceipt) {
      const result = await receipts.updateOne(
        {
          ...scope(c, row),
          leaseId: row.leaseId,
          status: 'leased',
          leaseUntil: { $gt: new Date() },
        },
        { $set: { status: 'sending' } },
      );
      return result.modifiedCount === 1;
    },
    async finish(
      c: WorkspaceContext,
      row: PrivateReceipt,
      outcome: {
        status: 'pending' | 'delivered' | 'uncertain';
        delayMs?: number;
        channel?: string;
        ts?: string;
        text?: string;
        layoutVersion?: 1;
      },
    ) {
      const { delayMs = 1500, ...fields } = outcome;
      const result = await receipts.updateOne(
        {
          ...scope(c, row),
          leaseId: row.leaseId,
          status: { $in: ['leased', 'sending', 'uncertain'] },
        },
        {
          $set: { ...fields, availableAt: new Date(Date.now() + delayMs) },
          $unset: { leaseId: '', leaseUntil: '' },
        },
      );
      return result.modifiedCount === 1;
    },
  };
}

export function createPrivateReceiptDelivery(options: {
  repository: ReturnType<typeof createPrivateReceiptRepository>;
  resolve(row: PrivateReceipt): Promise<WorkspaceContext>;
  load(context: WorkspaceContext, row: PrivateReceipt): Promise<EntryDraft>;
  authorize(context: WorkspaceContext): Promise<unknown>;
  confirmation(context: WorkspaceContext, entryId: string): Promise<{ text: string }>;
  reserve(context: WorkspaceContext): Promise<number>;
  post(
    context: WorkspaceContext,
    actorUserId: string,
    text: string,
    blocks: PrivateReceiptBlocks,
  ): Promise<{ channel: string; ts: string }>;
  update(
    context: WorkspaceContext,
    reference: { channel: string; ts: string },
    text: string,
    blocks: PrivateReceiptBlocks,
  ): Promise<unknown>;
}) {
  return {
    async runOnce() {
      const candidate = await options.repository.next();
      if (!candidate) return;
      let context: WorkspaceContext;
      try {
        context = await options.resolve(candidate);
        if (
          context.teamId !== candidate.teamId ||
          context.regionId !== candidate.regionId ||
          context.actorUserId !== candidate.actorUserId
        )
          throw new Error('PRIVATE_RECEIPT_TENANT_CHANGED');
      } catch {
        await options.repository.defer(candidate);
        return;
      }
      const row = await options.repository.claim(context, candidate);
      if (!row) return;
      let sending = false;
      try {
        await options.authorize(context);
        const draft = await options.load(context, row);
        if (draft.operationKey !== row.operationKey || draft.status === 'cancelled') {
          await options.repository.finish(context, row, { status: 'delivered', layoutVersion: 1 });
          return;
        }
        const confirmation =
          draft.status === 'saved' && draft.receiptEntryId
            ? await options.confirmation(context, draft.receiptEntryId)
            : undefined;
        const content = privateReceiptContent(draft, confirmation);
        if (!content) {
          await options.repository.finish(context, row, { status: 'pending' });
          return;
        }
        if (
          content.text === row.text &&
          row.channel &&
          row.ts &&
          (row.layoutVersion === 1 || content.blocks.length === 0)
        ) {
          await options.repository.finish(context, row, {
            status: content.complete ? 'delivered' : 'pending',
            layoutVersion: 1,
          });
          return;
        }
        const delayMs = await options.reserve(context);
        if (delayMs > 0) {
          await options.repository.finish(context, row, { status: 'pending', delayMs });
          return;
        }
        if (!(await options.repository.sending(context, row))) return;
        sending = true;
        const reference = row.channel && row.ts ? { channel: row.channel, ts: row.ts } : undefined;
        let result: { channel: string; ts: string };
        if (reference) {
          await options.update(context, reference, content.text, content.blocks);
          result = reference;
        } else result = await options.post(context, row.actorUserId, content.text, content.blocks);
        await options.repository.finish(context, row, {
          status: content.complete ? 'delivered' : 'pending',
          ...result,
          text: content.text,
          layoutVersion: 1,
        });
      } catch (error) {
        const slack = error as { retryAfter?: number; code?: string; data?: { error?: string } };
        const rateDelay = Number(slack?.retryAfter) * 1000;
        const rejected =
          slack?.code === 'slack_webapi_platform_error' &&
          slack.data?.error &&
          !['internal_error', 'fatal_error'].includes(slack.data.error);
        await options.repository.finish(context, row, {
          status: sending && !rejected && !(rateDelay > 0) ? 'uncertain' : 'pending',
          delayMs: rateDelay > 0 ? Math.min(300_000, rateDelay) : 30_000,
        });
      }
    },
  };
}
