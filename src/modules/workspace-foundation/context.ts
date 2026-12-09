import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import { type AdminCommitLimits, adminRetryDelay, assertAdminAttempt } from './admin-retries.ts';
import { isSlackWorkspaceAdmin } from './slack-roles.ts';

const slackId = z.string().regex(/^[A-Z][A-Z0-9]+$/);
const installationSchema = z.object({
  _id: slackId,
  teamId: slackId,
  appId: slackId,
  installerUserId: slackId,
  botUserId: slackId.optional(),
  active: z.literal(true),
  botToken: z.unknown().refine((value) => value !== undefined),
});
const regionSchema = z.object({
  _id: slackId,
  teamId: slackId,
  regionId: z.string().uuid(),
  adminUserIds: z.array(slackId).min(1),
});
const trustedContexts = new WeakSet<object>();
const automationContexts = new WeakSet<object>();

export function isAutomationContext(context: WorkspaceContext): boolean {
  return automationContexts.has(context);
}
export function assertAutomationContext(context: WorkspaceContext): void {
  assertWorkspaceContext(context);
  if (!isAutomationContext(context)) throw new Error('SYSTEM_CONTEXT_REQUIRED');
}

export interface WorkspaceContext {
  readonly teamId: string;
  readonly regionId: string;
  readonly actorUserId: string;
  readonly installationId: string;
}

export interface VerifiedSlackEnvelope {
  readonly teamId: string;
  readonly actorUserId: string;
  readonly appId: string;
}

export function assertWorkspaceContext(
  context: WorkspaceContext | undefined,
): asserts context is WorkspaceContext {
  if (!context || !trustedContexts.has(context)) {
    throw new Error('A foundation-validated workspace context is required.');
  }
}

export function createWorkspaceContextProvider(
  db: Db,
  client: MongoClient,
  appId: string,
  roles?: { lookup(context: WorkspaceContext): Promise<unknown>; now?: () => number },
) {
  const now = roles?.now ?? Date.now;
  const proofs = new WeakMap<ClientSession, { context: WorkspaceContext; expiresAt: number }>();
  const refreshRole = new Error('REFRESH_ADMIN_ROLE');
  function inheritedProof(context: WorkspaceContext, session: ClientSession) {
    const proof = proofs.get(session);
    if (!proof || proof.context !== context) throw new Error('NOT_FOUND_OR_FORBIDDEN');
    if (now() >= proof.expiresAt) throw new Error('ADMIN_AUTHORIZATION_EXPIRED');
  }
  async function inheritedAccess(context: WorkspaceContext) {
    if (!roles) return false;
    try {
      return isSlackWorkspaceAdmin(
        await roles.lookup(context),
        context.teamId,
        context.actorUserId,
      );
    } catch {
      throw new Error('NOT_FOUND_OR_FORBIDDEN');
    }
  }
  slackId.parse(appId);
  const installations = db.collection<{
    _id: string;
    teamId: string;
    appId: string;
    installerUserId: string;
    active: boolean;
    botToken?: unknown;
    authorizationFence?: number;
  }>('installations');
  const regions = db.collection<{
    _id: string;
    teamId: string;
    regionId: string;
    adminUserIds: string[];
    authorizationFence?: number;
  }>('regions');

  async function activeInstallation(teamId: string, session?: ClientSession) {
    const raw = await installations.findOne(
      { _id: teamId, teamId, appId, active: true },
      { session },
    );
    const parsed = installationSchema.safeParse(raw);
    if (!parsed.success || parsed.data.teamId !== teamId || parsed.data.appId !== appId) {
      throw new Error('No active installation exists for this workspace.');
    }
    return parsed.data;
  }

  async function mappedRegion(context: WorkspaceContext, session?: ClientSession) {
    assertWorkspaceContext(context);
    const installation = await activeInstallation(context.teamId, session);
    if (isAutomationContext(context) && installation.botUserId !== context.actorUserId)
      throw new Error('AUTOMATIC_INSTALLATION_UNAVAILABLE');
    const raw = await regions.findOne(
      { _id: context.teamId, teamId: context.teamId, regionId: context.regionId },
      { session },
    );
    const parsed = regionSchema.safeParse(raw);
    if (!parsed.success || parsed.data.regionId !== context.regionId) {
      throw new Error('Workspace region mapping is unavailable.');
    }
    return parsed.data;
  }

  return {
    async resolveAutomationContext(teamId: string): Promise<WorkspaceContext> {
      slackId.parse(teamId);
      try {
        await activeInstallation(teamId);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === 'No active installation exists for this workspace.'
        )
          throw new Error('AUTOMATIC_INSTALLATION_UNAVAILABLE');
        throw error;
      }
      const raw = await installations.findOne({ _id: teamId, teamId, appId, active: true });
      const bot = z.object({ botUserId: slackId }).parse(raw);
      const context = await this.resolveWorkspaceContext({
        teamId,
        actorUserId: bot.botUserId,
        appId,
      });
      automationContexts.add(context);
      return context;
    },
    async resolveWorkspaceContext(envelope: VerifiedSlackEnvelope): Promise<WorkspaceContext> {
      // The caller must pass a payload after transport signature verification.
      const teamId = slackId.parse(envelope.teamId);
      const actorUserId = slackId.parse(envelope.actorUserId);
      if (envelope.appId !== appId) throw new Error('Unexpected Slack application ID.');
      const installation = await activeInstallation(teamId);
      await regions.updateOne(
        { _id: teamId },
        {
          $setOnInsert: {
            teamId,
            regionId: randomUUID(),
            adminUserIds: [installation.installerUserId],
          },
        },
        { upsert: true },
      );
      const region = regionSchema.parse(await regions.findOne({ _id: teamId, teamId }));
      const context = Object.freeze({
        teamId,
        regionId: region.regionId,
        actorUserId,
        installationId: teamId,
      });
      trustedContexts.add(context);
      return context;
    },
    assertActive: mappedRegion,
    async fenceActive(context: WorkspaceContext, session: ClientSession): Promise<void> {
      await mappedRegion(context, session);
      const result = await installations.updateOne(
        { _id: context.teamId, teamId: context.teamId, appId, active: true },
        { $inc: { authorizationFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('NOT_FOUND_OR_FORBIDDEN');
    },
    async requireAdmin(context: WorkspaceContext, session?: ClientSession): Promise<void> {
      const region = await mappedRegion(context, session);
      if (region.adminUserIds.includes(context.actorUserId)) return;
      if (session) return inheritedProof(context, session);
      if (!(await inheritedAccess(context))) throw new Error('NOT_FOUND_OR_FORBIDDEN');
    },
    async withAdminCommit<T>(
      context: WorkspaceContext,
      action: (session: ClientSession) => Promise<T>,
      limits: AdminCommitLimits = { maxAttempts: 3, deadline: Date.now() + 10000 },
    ): Promise<T> {
      assertWorkspaceContext(context);
      const session = client.startSession();
      try {
        for (let attempt = 1; ; attempt++) {
          const wait = adminRetryDelay(attempt, limits, Date.now());
          if (wait > 0) await delay(wait);
          const region = await mappedRegion(context);
          const inherited =
            !region.adminUserIds.includes(context.actorUserId) && (await inheritedAccess(context));
          if (!inherited && !region.adminUserIds.includes(context.actorUserId))
            throw new Error('NOT_FOUND_OR_FORBIDDEN');
          assertAdminAttempt(attempt, limits, Date.now());
          if (inherited) proofs.set(session, { context, expiresAt: now() + 10000 });
          let entered = false;
          try {
            return await session.withTransaction(
              async () => {
                // End the driver's immediate retry loop so fresh Slack role reads happen
                // outside the next transaction, after bounded backoff.
                if (entered) throw refreshRole;
                entered = true;
                if (inherited) inheritedProof(context, session);
                const installation = await installations.updateOne(
                  { _id: context.teamId, teamId: context.teamId, appId, active: true },
                  { $inc: { authorizationFence: 1 } },
                  { session },
                );
                if (installation.matchedCount !== 1)
                  throw new Error('No active installation exists for this workspace.');
                const result = await regions.updateOne(
                  {
                    _id: context.teamId,
                    teamId: context.teamId,
                    regionId: context.regionId,
                    ...(inherited ? {} : { adminUserIds: context.actorUserId }),
                  },
                  { $inc: { authorizationFence: 1 } },
                  { session },
                );
                if (result.matchedCount !== 1) throw new Error('NOT_FOUND_OR_FORBIDDEN');
                const value = await action(session);
                if (inherited) inheritedProof(context, session);
                assertAdminAttempt(attempt, limits, Date.now());
                return value;
              },
              { maxCommitTimeMS: 5000 },
            );
          } catch (error) {
            if (error !== refreshRole) throw error;
          } finally {
            proofs.delete(session);
          }
        }
      } finally {
        await session.endSession();
      }
    },
  };
}
