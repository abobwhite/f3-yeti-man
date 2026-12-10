import { createHash, randomUUID } from 'node:crypto';
import type { ClientSession, Db, Filter, MongoClient } from 'mongodb';
import { z } from 'zod';
import { regionLocalDate, selectReportSeason } from '../../shared/season-selector.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import {
  assertWorkspaceContext,
  type createWorkspaceContextProvider,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import {
  adminQuerySchema,
  historicalAoOptions,
  lifecycleCommandSchema,
  lifecycleEntry,
} from './admin-entry-rules.ts';
import {
  createEntryRepository,
  type Entry,
  entrySchema,
  type SaveReceipt,
} from './entry-repository.ts';
import { assertReceiptMatches } from './entry-rules.ts';
import { publishedEntries } from './published-scores.ts';
import { createSeasonRepository } from './season-repository.ts';

// One row/section leaves room for controls within Slack's 100-block limit.
export const ADMIN_ENTRY_CAPACITY = 93;
const cursorSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  query: adminQuerySchema,
  startAt: z.date(),
  entryId: z.uuid(),
  expiresAt: z.date(),
});
const requestSchema = lifecycleCommandSchema.extend({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  createdAt: z.date(),
});
export type LifecycleRequest = z.infer<typeof requestSchema>;
export function createAdminEntries(options: {
  db: Db;
  client: MongoClient;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'requireAdmin' | 'assertActive' | 'withAdminCommit'
  >;
  readConfigured(c: WorkspaceContext, session?: ClientSession): Promise<ReadyConfiguration>;
  authorizeMember(c: WorkspaceContext): Promise<unknown>;
  now?: () => Date;
}) {
  const { db, contexts, readConfigured } = options;
  const now = options.now ?? (() => new Date());
  const repository = createEntryRepository(db);
  const seasons = createSeasonRepository(db);
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId };
  };
  const actor = (c: WorkspaceContext) => ({ ...scope(c), actorUserId: c.actorUserId });
  async function authorize(c: WorkspaceContext) {
    await contexts.requireAdmin(c);
    await options.authorizeMember(c);
  }
  async function retainedIdentity(
    c: WorkspaceContext,
    field: 'workoutReference.aoId' | 'paxUserIds',
    id: string,
    session: ClientSession,
  ) {
    return (
      !!(await db
        .collection('entries')
        .findOne({ ...scope(c), [field]: id }, { session, projection: { _id: 1 } })) ||
      !!(await db
        .collection('entryRevisions')
        .findOne(
          { ...scope(c), $or: [{ [`before.${field}`]: id }, { [`after.${field}`]: id }] },
          { session, projection: { _id: 1 } },
        ))
    );
  }
  async function retainedAos(
    c: WorkspaceContext,
    collection: 'entries' | 'entryRevisions',
    prefix: '' | 'before.' | 'after.',
  ) {
    return (
      await db
        .collection(collection)
        .aggregate([
          { $match: { ...scope(c), [`${prefix}workoutReference.aoId`]: { $type: 'string' } } },
          {
            $group: {
              _id: `$${prefix}workoutReference.aoId`,
              name: { $max: `$${prefix}nationReference.aoName` },
            },
          },
        ])
        .toArray()
    ).map((raw) => {
      const row = z
        .object({ _id: z.uuid(), name: z.string().min(1).max(300).nullish() })
        .parse(raw);
      return { aoId: row._id, name: row.name };
    });
  }
  return {
    async list(c: WorkspaceContext, raw: unknown = {}, cursor?: string) {
      await authorize(c);
      const requested = adminQuerySchema.parse(raw);
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        const config = await readConfigured(c, session);
        const catalog = await seasons.list(c.teamId, c.regionId, session);
        let query = requested;
        let boundary: z.infer<typeof cursorSchema> | undefined;
        if (cursor) {
          const stored = await db
            .collection<z.infer<typeof cursorSchema>>('adminEntryCursors')
            .findOne({ ...actor(c), _id: z.uuid().parse(cursor) }, { session });
          if (!stored) throw new Error('BROWSER_EXPIRED');
          boundary = cursorSchema.parse(stored);
          if (
            boundary.expiresAt <= now() ||
            JSON.stringify(boundary.query) !== JSON.stringify(requested)
          )
            throw new Error('BROWSER_EXPIRED');
        }
        if (query.season === 'current') {
          try {
            query = {
              ...query,
              season: selectReportSeason(catalog, regionLocalDate(now(), config.timezone)).seasonId,
            };
          } catch {
            return { query, config, seasons: catalog, rows: [], total: 0, selectionRequired: true };
          }
        }
        if (query.season !== 'all' && !catalog.some((s) => s.seasonId === query.season))
          throw new Error('SEASON_NOT_FOUND');
        const filter: Filter<Entry> = {
          ...scope(c),
          ...(query.season === 'all' ? {} : { seasonId: query.season }),
          ...(query.status === 'all' ? {} : { status: query.status }),
          ...(query.aoId ? { 'workoutReference.aoId': query.aoId } : {}),
          ...(query.paxUserId ? { paxUserIds: query.paxUserId } : {}),
        };
        // Past credited identities remain valid even after the last matching entry is corrected.
        if (
          query.aoId &&
          !config.aos.some((a) => a.aoId === query.aoId) &&
          !(await retainedIdentity(c, 'workoutReference.aoId', query.aoId, session))
        )
          throw new Error('BROWSER_FILTER_INVALID');
        if (query.paxUserId && !(await retainedIdentity(c, 'paxUserIds', query.paxUserId, session)))
          throw new Error('BROWSER_FILTER_INVALID');
        const total = await db.collection<Entry>('entries').countDocuments(filter, { session });
        const direction = query.sort === 'newest' ? -1 : 1;
        const comparison = direction === 1 ? '$gt' : '$lt';
        if (boundary)
          filter.$or = [
            { 'workoutReference.startAtUtc': { [comparison]: boundary.startAt } },
            {
              'workoutReference.startAtUtc': boundary.startAt,
              entryId: { [comparison]: boundary.entryId },
            },
          ];
        const rawRows = await db
          .collection<Entry>('entries')
          .find(filter, { session })
          .sort({ 'workoutReference.startAtUtc': direction, entryId: direction })
          .limit(ADMIN_ENTRY_CAPACITY + 1)
          .toArray();
        const more = rawRows.length > ADMIN_ENTRY_CAPACITY;
        const entries = await publishedEntries(
          db,
          rawRows
            .slice(0, more ? ADMIN_ENTRY_CAPACITY - 1 : ADMIN_ENTRY_CAPACITY)
            .map((x) => entrySchema.parse(x)),
          session,
        );
        let nextCursor: string | undefined;
        if (more) {
          const last = entries.at(-1);
          if (!last) throw new Error('BROWSER_QUERY_INVALID');
          nextCursor = randomUUID();
          await db.collection<z.infer<typeof cursorSchema>>('adminEntryCursors').insertOne(
            cursorSchema.parse({
              _id: nextCursor,
              ...actor(c),
              query,
              startAt: last.workoutReference.startAtUtc,
              entryId: last.entryId,
              expiresAt: new Date(now().getTime() + 30 * 60_000),
            }),
            { session },
          );
        }
        return {
          query,
          config,
          seasons: catalog,
          total,
          selectionRequired: false,
          nextCursor,
          rows: entries.map((entry) => ({
            entry,
            season: (() => {
              const s = catalog.find((s) => s.seasonId === entry.seasonId);
              if (!s) throw new Error('SEASON_NOT_FOUND');
              return s;
            })(),
            aoName:
              config.aos.find((a) => a.aoId === entry.workoutReference.aoId)?.name ??
              entry.nationReference?.aoName ??
              'Historical AO',
          })),
        };
      });
    },
    async detail(c: WorkspaceContext, entryId: string) {
      await authorize(c);
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        const config = await readConfigured(c, session);
        const entry = await repository.get(c, z.uuid().parse(entryId), session);
        if (!entry) throw new Error('NOT_FOUND_OR_FORBIDDEN');
        const season = await seasons.get(c.teamId, c.regionId, entry.seasonId, session);
        if (!season) throw new Error('SEASON_NOT_FOUND');
        return {
          entry,
          season,
          aoName:
            config.aos.find((a) => a.aoId === entry.workoutReference.aoId)?.name ??
            entry.nationReference?.aoName ??
            'Historical AO',
        };
      });
    },
    async identities(c: WorkspaceContext) {
      await authorize(c);
      const config = await readConfigured(c);
      const catalog = await seasons.list(c.teamId, c.regionId);
      const [currentAos, afterAos, beforeAos, currentPax, afterPax, beforePax] = await Promise.all([
        retainedAos(c, 'entries', ''),
        retainedAos(c, 'entryRevisions', 'after.'),
        retainedAos(c, 'entryRevisions', 'before.'),
        db.collection('entries').distinct('paxUserIds', scope(c)),
        db
          .collection('entryRevisions')
          .distinct('after.paxUserIds', { ...scope(c), 'after.paxUserIds': { $type: 'array' } }),
        db
          .collection('entryRevisions')
          .distinct('before.paxUserIds', { ...scope(c), 'before.paxUserIds': { $type: 'array' } }),
      ]);
      const pax = [...new Set([...currentPax, ...afterPax, ...beforePax])];
      return {
        seasons: catalog,
        aos: historicalAoOptions(config.aos, [...currentAos, ...afterAos, ...beforeAos]),
        pax: pax.map((x) =>
          z
            .string()
            .regex(/^[A-Z][A-Z0-9]+$/)
            .parse(x),
        ),
      };
    },
    async transition(c: WorkspaceContext, raw: unknown) {
      await authorize(c);
      const command = lifecycleCommandSchema.parse(raw);
      const hash = createHash('sha256').update(JSON.stringify(command)).digest('hex');
      return contexts.withAdminCommit(c, async (session) => {
        await contexts.requireAdmin(c, session);
        const config = await readConfigured(c, session);
        const receipt = await repository.receipt(c, command.operationKey, session);
        if (receipt) {
          assertReceiptMatches(receipt, c.actorUserId, hash);
          return receipt;
        }
        const before = await repository.get(c, command.entryId, session);
        if (!before) throw new Error('NOT_FOUND_OR_FORBIDDEN');
        await seasons.fenceOpen(c.teamId, c.regionId, before.seasonId, session);
        const after = lifecycleEntry(
          before,
          command.action,
          command.expectedVersion,
          command.reason,
          c.actorUserId,
          now(),
        );
        const result: SaveReceipt = {
          ...scope(c),
          entryId: after.entryId,
          actorUserId: c.actorUserId,
          payloadHash: hash,
          operationKey: command.operationKey,
          version: after.version,
          outcome: 'saved',
          committedAt: now(),
        };
        if (after !== before) {
          const destination =
            before.nationReference?.destinationChannelId ??
            before.nationReference?.source.channelId ??
            config.aos.find((a) => a.aoId === before.workoutReference.aoId)?.channelId;
          if (!destination) throw new Error('SUMMARY_CONFIGURATION_UNAVAILABLE');
          await repository.save(c, before, after, session);
          await repository.recordEffects(
            c,
            before,
            after,
            result,
            command.reason,
            destination,
            undefined,
            session,
            command.action,
          );
        }
        await repository.recordReceipt(c, result, session);
        return result;
      });
    },
    async queue(
      c: WorkspaceContext,
      raw: unknown,
      enqueue: (
        c: WorkspaceContext,
        input: { operationKey: string; type: string; payloadRef: string },
        session: ClientSession,
      ) => Promise<unknown>,
    ) {
      await authorize(c);
      const command = lifecycleCommandSchema.parse(raw);
      return contexts.withAdminCommit(c, async (session) => {
        await readConfigured(c, session);
        const entry = await repository.get(c, command.entryId, session);
        if (!entry) throw new Error('NOT_FOUND_OR_FORBIDDEN');
        const season = await seasons.get(c.teamId, c.regionId, entry.seasonId, session);
        if (!season || season.locked) throw new Error('SEASON_LOCKED');
        if (season.pendingScoringOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
        lifecycleEntry(
          entry,
          command.action,
          command.expectedVersion,
          command.reason,
          c.actorUserId,
          now(),
        );
        const request = requestSchema.parse({
          _id: randomUUID(),
          ...actor(c),
          ...command,
          createdAt: now(),
        });
        await db
          .collection<LifecycleRequest>('entryLifecycleRequests')
          .insertOne(request, { session });
        await enqueue(
          c,
          { operationKey: command.operationKey, type: 'entry-lifecycle', payloadRef: request._id },
          session,
        );
        return request;
      });
    },
    async request(teamId: string, regionId: string, id: string) {
      return requestSchema.parse(
        await db
          .collection<LifecycleRequest>('entryLifecycleRequests')
          .findOne({ teamId, regionId, _id: z.uuid().parse(id) }),
      );
    },
  };
}
export type AdminEntries = ReturnType<typeof createAdminEntries>;
export type AdminEntryList = Awaited<ReturnType<AdminEntries['list']>>;
