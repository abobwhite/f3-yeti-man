import { randomUUID } from 'node:crypto';
import type { HomeView } from '@slack/types';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';
/** Serialize Home rendering/delivery per tenant+actor, across workers and restarts.
 * Render only after acquiring the lease, so delayed jobs always send the latest result.
 */
export function createHomePublication(db: Db, now = () => new Date()) {
  const publications = db.collection<{
    _id: string;
    teamId: string;
    regionId: string;
    actorUserId: string;
    leaseId?: string;
    leaseUntil?: Date;
    page?: number;
  }>('homePublications');
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return {
      _id: `${c.teamId}:${c.regionId}:${c.actorUserId}`,
      teamId: c.teamId,
      regionId: c.regionId,
      actorUserId: c.actorUserId,
    };
  };
  async function initialize(c: WorkspaceContext) {
    try {
      await publications.updateOne(scope(c), { $setOnInsert: { page: 0 } }, { upsert: true });
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 11000)) throw error;
    }
  }
  return {
    async page(c: WorkspaceContext, page: number) {
      z.number().int().nonnegative().parse(page);
      await initialize(c);
      await publications.updateOne(scope(c), { $set: { page } });
    },
    async publish(
      c: WorkspaceContext,
      render: (page: number) => Promise<HomeView>,
      send: (view: HomeView) => Promise<unknown>,
    ) {
      await initialize(c);
      const leaseId = randomUUID();
      const lease = await publications.findOneAndUpdate(
        { ...scope(c), $or: [{ leaseUntil: { $lte: now() } }, { leaseUntil: { $exists: false } }] },
        { $set: { leaseId, leaseUntil: new Date(now().getTime() + 60_000) } },
        { returnDocument: 'after' },
      );
      if (!lease) return false;
      try {
        const decoded = z.object({ page: z.number().int().nonnegative().default(0) }).parse(lease);
        const view = await render(decoded.page);
        const current = await publications.findOne({
          ...scope(c),
          leaseId,
          leaseUntil: { $gt: new Date(now().getTime() + 15_000) },
        });
        if (!current) return false;
        await send(view);
        return true;
      } finally {
        await publications.updateOne(
          { ...scope(c), leaseId },
          { $unset: { leaseId: '', leaseUntil: '' } },
        );
      }
    },
  };
}
