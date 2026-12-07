import type { Db } from 'mongodb';
import { z } from 'zod';
import { actionBlock, button, plainTextSections, sectionBlock } from '../../shared/slack-blocks.ts';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';
export const resultMayReplace = (incoming: number, current: number) => incoming > current;
export type HomeResult = { id: string; message: string; status: 'success' | 'failure' };
export function homeResultBlocks(result?: HomeResult) {
  return result
    ? [
        sectionBlock(`*${result.status === 'success' ? '🟢 Success' : '🔴 Failed'}*`),
        ...plainTextSections(result.message),
        actionBlock(button('Dismiss result', 'yeti_home_result_dismiss', result.id)),
        { type: 'divider' },
      ]
    : [];
}
const schema = z.object({
  _id: z.string(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  id: z.string(),
  message: z.string(),
  status: z.enum(['success', 'failure']),
  startedAt: z.date(),
  dismissed: z.boolean(),
});
/** One durable actor/tenant result. Ordering uses action start time, never delayed delivery time. */
export function createHomeResults(db: Db) {
  const results = db.collection<z.infer<typeof schema>>('homeResults');
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return {
      _id: `${c.teamId}:${c.regionId}:${c.actorUserId}`,
      teamId: c.teamId,
      regionId: c.regionId,
      actorUserId: c.actorUserId,
    };
  };
  return {
    async record(c: WorkspaceContext, result: HomeResult, startedAt: Date) {
      const filter = scope(c);
      const next = schema.parse({ ...filter, ...result, startedAt, dismissed: false });
      const newer = {
        $or: [
          { $eq: [{ $type: '$startedAt' }, 'missing'] },
          { $lt: ['$startedAt', { $literal: startedAt }] },
        ],
      };
      const fields = Object.fromEntries(
        Object.entries(next).map(([key, value]) => [
          key,
          key in filter ? { $literal: value } : { $cond: [newer, { $literal: value }, `$${key}`] },
        ]),
      );
      const update = () => results.updateOne(filter, [{ $set: fields }], { upsert: true });
      try {
        await update();
      } catch (error) {
        // Two first writes may race the unique actor key; retry as an ordinary update.
        if (!(error instanceof Error && 'code' in error && error.code === 11000)) throw error;
        await update();
      }
    },
    async read(c: WorkspaceContext) {
      const raw = await results.findOne(scope(c));
      return raw && !raw.dismissed ? schema.parse(raw) : undefined;
    },
    async dismiss(c: WorkspaceContext, id: string) {
      await results.updateOne({ ...scope(c), id }, { $set: { dismissed: true } });
    },
  };
}
