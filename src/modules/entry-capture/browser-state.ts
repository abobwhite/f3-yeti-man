import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { adminQuerySchema } from '../entry-ledger/admin-entry-rules.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';

const stateSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  query: adminQuerySchema,
  cursor: z.uuid().optional(),
  expiresAt: z.date(),
  createdAt: z.date(),
});
export type BrowserState = z.infer<typeof stateSchema>;
export function createBrowserState(db: Db, now = () => new Date()) {
  const rows = db.collection<BrowserState>('adminBrowserStates');
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  return {
    async get(c: WorkspaceContext, id: string) {
      const row = await rows.findOne({
        ...scope(c),
        _id: z.uuid().parse(id),
        expiresAt: { $gt: now() },
      });
      if (!row) throw new Error('BROWSER_EXPIRED');
      return stateSchema.parse(row);
    },
    async latest(c: WorkspaceContext) {
      const row = await rows.findOne(
        { ...scope(c), expiresAt: { $gt: now() } },
        { sort: { createdAt: -1, _id: -1 } },
      );
      return row ? stateSchema.parse(row) : undefined;
    },
    async save(c: WorkspaceContext, query: unknown, cursor?: string) {
      const row = stateSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        query,
        ...(cursor ? { cursor } : {}),
        createdAt: now(),
        expiresAt: new Date(now().getTime() + 30 * 60_000),
      });
      await rows.insertOne(row);
      return row;
    },
  };
}

/** Reopen the same capacity segment; expiry resets position, never query or authorization. */
export async function reopenBrowser<T>(
  state: Pick<BrowserState, 'query' | 'cursor'> | undefined,
  load: (query: BrowserState['query'], cursor?: string) => Promise<T>,
): Promise<T> {
  const query = state?.query ?? { season: 'current', status: 'active', sort: 'newest' };
  try {
    return await load(query, state?.cursor);
  } catch (error) {
    if (!state?.cursor || !(error instanceof Error) || error.message !== 'BROWSER_EXPIRED')
      throw error;
    return load(query);
  }
}
