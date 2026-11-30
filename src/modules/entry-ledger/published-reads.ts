import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { entrySchema } from './entry-repository.ts';
import { publishedEntries } from './published-scores.ts';
import { createSeasonRepository } from './season-repository.ts';

const cursorSchema = z.object({
  _id: z.uuid(),
  readId: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  seasonId: z.uuid(),
  seasonVersion: z.number().int(),
  mutationFence: z.number().int(),
  generationId: z.string(),
  pendingOperationId: z.string().optional(),
  after: z.string().optional(),
  limit: z.number().int().min(1).max(500),
  expiresAt: z.date(),
});
/** Disposable read receipts are invalidated at publication; future report snapshots must retain and validate readId. */
export function createPublishedReads(
  db: Db,
  client: MongoClient,
  assertActive: (c: WorkspaceContext, session?: ClientSession) => Promise<unknown>,
  now = () => new Date(),
) {
  const cursors = db.collection<z.infer<typeof cursorSchema>>('ledgerReadCursors');
  const seasons = createSeasonRepository(db);
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  async function snapshot<T>(c: WorkspaceContext, action: (session: ClientSession) => Promise<T>) {
    const session = client.startSession();
    try {
      return await session.withTransaction(
        async () => {
          await assertActive(c, session);
          return action(session);
        },
        { readConcern: { level: 'snapshot' }, maxCommitTimeMS: 5000 },
      );
    } finally {
      await session.endSession();
    }
  }
  async function validate(c: WorkspaceContext, id: string, session: ClientSession) {
    const raw = await cursors.findOne(
      { ...scope(c), _id: z.uuid().parse(id), expiresAt: { $gt: now() } },
      { session },
    );
    if (!raw) throw new Error('READ_REFRESH_REQUIRED');
    const cursor = cursorSchema.parse(raw);
    const season = await seasons.get(c.teamId, c.regionId, cursor.seasonId, session);
    if (
      !season ||
      season.version !== cursor.seasonVersion ||
      season.mutationFence !== cursor.mutationFence ||
      (season.publishedScoring?.generationId ?? 'legacy') !== cursor.generationId ||
      season.pendingScoringOperationId !== cursor.pendingOperationId
    )
      throw new Error('READ_REFRESH_REQUIRED');
    return { cursor, season };
  }
  return {
    async page(c: WorkspaceContext, input: { seasonId?: string; cursor?: string; limit?: number }) {
      return snapshot(c, async (session) => {
        let cursor: z.infer<typeof cursorSchema>;
        if (input.cursor) ({ cursor } = await validate(c, input.cursor, session));
        else {
          const season = await seasons.get(
            c.teamId,
            c.regionId,
            z.uuid().parse(input.seasonId),
            session,
          );
          if (!season) throw new Error('SEASON_NOT_FOUND');
          const id = randomUUID();
          cursor = cursorSchema.parse({
            ...scope(c),
            _id: id,
            readId: id,
            seasonId: season.seasonId,
            seasonVersion: season.version,
            mutationFence: season.mutationFence,
            generationId: season.publishedScoring?.generationId ?? 'legacy',
            ...(season.pendingScoringOperationId
              ? { pendingOperationId: season.pendingScoringOperationId }
              : {}),
            limit: input.limit ?? 100,
            expiresAt: new Date(now().getTime() + 15 * 60000),
          });
          await cursors.insertOne(cursor, { session });
        }
        const raw = await db
          .collection('entries')
          .find(
            {
              teamId: c.teamId,
              regionId: c.regionId,
              seasonId: cursor.seasonId,
              ...(cursor.after ? { entryId: { $gt: cursor.after } } : {}),
            },
            { session },
          )
          .sort({ entryId: 1 })
          .limit(cursor.limit + 1)
          .toArray();
        const entries = await publishedEntries(
          db,
          raw.slice(0, cursor.limit).map((value) => entrySchema.parse(value)),
          session,
        );
        let nextCursor: string | undefined;
        const last = entries.at(-1);
        if (raw.length > cursor.limit && last) {
          nextCursor = randomUUID();
          await cursors.insertOne({ ...cursor, _id: nextCursor, after: last.entryId }, { session });
        }
        return {
          entries,
          nextCursor,
          readId: cursor.readId,
          generationId: cursor.generationId,
          pending: !!cursor.pendingOperationId,
          shareable: !cursor.pendingOperationId,
          warnings: cursor.pendingOperationId
            ? [
                'Scoring update in progress — last complete generation; refresh and review before sharing.',
              ]
            : [],
        };
      });
    },
    async assertCurrent(c: WorkspaceContext, readId: string, forShare = true) {
      return snapshot(c, async (session) => {
        const { cursor } = await validate(c, readId, session);
        if (forShare && cursor.pendingOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
      });
    },
  };
}
