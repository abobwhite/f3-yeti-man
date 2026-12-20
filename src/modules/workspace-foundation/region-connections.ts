import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import {
  assertWorkspaceContext,
  type createWorkspaceContextProvider,
  type WorkspaceContext,
} from './context.ts';
import { createF3NationClient } from './f3-nation/client.ts';
import { createF3Directory, type F3Directory, f3Id, readF3Region } from './f3-nation/directory.ts';
import {
  assertRegionConnectionChange,
  verifyRegionEditor,
} from './f3-nation/region-connection-rules.ts';
import { encryptedTokenSchema, type TokenCipher } from './token-crypto.ts';

const connectionSchema = z.object({
  _id: z.string(),
  teamId: z.string(),
  regionId: z.uuid(),
  f3NationRegionId: f3Id,
  version: z.number().int().positive(),
  credential: encryptedTokenSchema.optional(),
  lastOperationId: z.string(),
  updatedAt: z.date(),
  updatedBy: z.string(),
});
type Connection = z.infer<typeof connectionSchema>;
export async function provisionRegionConnectionIndexes(db: Db) {
  await db
    .collection('nationConnections')
    .createIndexes([{ key: { teamId: 1, regionId: 1 }, unique: true }]);
  await db
    .collection('nationConnectionAudit')
    .createIndexes([{ key: { teamId: 1, regionId: 1, version: 1 }, unique: true }]);
  await db.collection('regionConfigurations').createIndexes([{ key: { f3NationRegionId: 1 } }]);
}
export function createRegionConnections(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'assertActive' | 'requireAdmin' | 'withAdminCommit'
  >;
  cipher: TokenCipher;
  baseUrl: string;
  verify?: typeof verifyRegionEditor;
  makeClient?: (key: string) => ReturnType<typeof createF3NationClient>;
  now?: () => Date;
}) {
  const { db, contexts, cipher } = options,
    now = options.now ?? (() => new Date());
  const origin = new URL(options.baseUrl).origin;
  const makeClient =
    options.makeClient ?? ((key: string) => createF3NationClient({ baseUrl: origin, apiKey: key }));
  const connections = db.collection<Connection>('nationConnections');
  const directories = new Map<string, { version: number; value: F3Directory }>();
  const claims = db.collection<{ _id: string; teamId: string; regionId: string; createdAt: Date }>(
    'nationRegionClaims',
  );
  const scope = (c: WorkspaceContext) => ({
    _id: c.teamId,
    teamId: c.teamId,
    regionId: c.regionId,
  });
  const aad = (c: WorkspaceContext, id: number) =>
    `nation:${origin}:${c.teamId}:${c.regionId}:${id}`;
  async function read(c: WorkspaceContext, session?: ClientSession) {
    assertWorkspaceContext(c);
    await contexts.assertActive(c, session);
    const raw = await connections.findOne(scope(c), { session });
    if (!raw?.credential) throw Error('REGIONAL_CONNECTION_REQUIRED');
    return connectionSchema.extend({ credential: encryptedTokenSchema }).parse(raw);
  }
  async function assertLinked(c: WorkspaceContext, id: number, session?: ClientSession) {
    const row = await read(c, session);
    if (row.f3NationRegionId !== id) throw Error('REGION_RELINK_FORBIDDEN');
    const claim = await claims.findOne(
      { _id: `${origin}:${id}`, teamId: c.teamId, regionId: c.regionId },
      { session },
    );
    if (!claim) throw Error('REGION_ALREADY_CLAIMED');
    if (session) {
      const fenced = await connections.updateOne(
        { ...scope(c), version: row.version },
        { $inc: { accessFence: 1 } },
        { session },
      );
      if (fenced.matchedCount !== 1) throw Error('REGIONAL_CONNECTION_CHANGED');
    }
    return row;
  }
  return {
    assertLinked,
    async status(c: WorkspaceContext) {
      await contexts.requireAdmin(c);
      const raw = await connections.findOne(scope(c));
      if (!raw) return undefined;
      const row = connectionSchema.parse(raw);
      return {
        f3NationRegionId: row.f3NationRegionId,
        version: row.version,
        connected: !!row.credential,
        updatedAt: row.updatedAt,
      };
    },
    async client(c: WorkspaceContext) {
      const row = await read(c);
      await assertLinked(c, row.f3NationRegionId);
      let key: string;
      try {
        key = cipher.decrypt(row.credential, aad(c, row.f3NationRegionId));
      } catch {
        throw Error('REGIONAL_KEY_UNAVAILABLE');
      }
      const api = makeClient(key);
      async function current() {
        const latest = await assertLinked(c, row.f3NationRegionId);
        if (latest.version !== row.version) throw Error('REGIONAL_CONNECTION_CHANGED');
      }
      return {
        connectionVersion: row.version,
        get: async (...args: Parameters<typeof api.get>) => {
          await current();
          return api.get(args[0], args[1], true);
        },
        updateEventInstance: async (...args: Parameters<typeof api.updateEventInstance>) => {
          await current();
          return api.updateEventInstance(...args);
        },
      };
    },
    async regionDetails(c: WorkspaceContext, id: number) {
      return readF3Region(await this.client(c), id);
    },
    async directory(c: WorkspaceContext): Promise<F3Directory> {
      const api = await this.client(c),
        key = `${c.teamId}:${c.regionId}`,
        version = api.connectionVersion;
      const old = directories.get(key);
      if (old?.version === version) return old.value;
      const value = createF3Directory(api);
      if (directories.size >= 100) directories.delete(directories.keys().next().value as string);
      directories.set(key, { version, value });
      return value;
    },
    async save(
      c: WorkspaceContext,
      officialRegionId: number,
      rawKey: string,
      expectedVersion: number,
      operationId: string,
      checkCatalog = false,
    ) {
      await contexts.requireAdmin(c);
      const id = f3Id.parse(officialRegionId),
        key = z.string().trim().min(1).max(8192).parse(rawKey);
      z.number().int().nonnegative().parse(expectedVersion);
      z.string().min(1).max(100).parse(operationId);
      const api = makeClient(key);
      await (options.verify ?? verifyRegionEditor)(api, id);
      // Check that setup can actually load the chosen region before replacing a working key.
      const catalog = checkCatalog
        ? await createF3Directory({ get: (path, query) => api.get(path, query, true) }).region(id)
        : undefined;
      const credential = cipher.encrypt(key, aad(c, id));
      try {
        const saved = await contexts.withAdminCommit(c, async (session) => {
          const old = await connections.findOne(scope(c), { session });
          if (old?.lastOperationId === operationId) {
            if (
              !old.credential ||
              old.f3NationRegionId !== id ||
              cipher.decrypt(old.credential, aad(c, id)) !== key
            )
              throw Error('REGIONAL_CONNECTION_CHANGED');
            return { f3NationRegionId: old.f3NationRegionId, version: old.version };
          }
          const config = await db
            .collection('regionConfigurations')
            .findOne({ teamId: c.teamId, regionId: c.regionId }, { session });
          assertRegionConnectionChange(old, id, expectedVersion, config?.f3NationRegionId);
          if (
            await db
              .collection('regionConfigurations')
              .findOne({ f3NationRegionId: id, teamId: { $ne: c.teamId } }, { session })
          )
            throw Error('REGION_ALREADY_CLAIMED');
          await claims.updateOne(
            { _id: `${origin}:${id}`, teamId: c.teamId, regionId: c.regionId },
            { $setOnInsert: { createdAt: now() } },
            { upsert: true, session },
          );
          const row: Connection = {
            ...scope(c),
            f3NationRegionId: id,
            credential,
            version: expectedVersion + 1,
            lastOperationId: operationId,
            updatedAt: now(),
            updatedBy: c.actorUserId,
          };
          if (old) {
            const saved = await connections.replaceOne(
              { ...scope(c), version: expectedVersion },
              row,
              { session },
            );
            if (saved.matchedCount !== 1) throw Error('REGIONAL_CONNECTION_CHANGED');
          } else await connections.insertOne(row, { session });
          await db.collection('nationConnectionAudit').insertOne(
            {
              teamId: c.teamId,
              regionId: c.regionId,
              f3NationRegionId: id,
              version: row.version,
              action: old ? 'rotated' : 'connected',
              actorUserId: c.actorUserId,
              at: now(),
            },
            { session },
          );
          return { f3NationRegionId: id, version: row.version };
        });
        return { ...saved, ...(catalog ? { catalog } : {}) };
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 11000)
          throw Error('REGION_ALREADY_CLAIMED');
        throw error;
      }
    },
  };
}
export type RegionConnections = ReturnType<typeof createRegionConnections>;
