import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import type { createWorkspaceContextProvider, WorkspaceContext } from './context.ts';
import { type MemberClient, requireMember } from './members.ts';
import type { createOperationRepository, Operation } from './operations.ts';

const slackId = z.string().regex(/^[A-Z][A-Z0-9]+$/);
export function validateAdminUserIds(input: unknown): string[] {
  const ids = z.array(slackId).max(100).parse(input);
  if (!ids.length) throw new Error('FINAL_ADMIN_REQUIRED');
  if (new Set(ids).size !== ids.length) throw new Error('DUPLICATE_ADMIN');
  return ids;
}
const regionSchema = z.object({
  adminUserIds: z.array(slackId).min(1),
  adminRevision: z.number().int().nonnegative().default(0),
});
const draftSchema = z.object({
  _id: z.uuid(),
  teamId: slackId,
  regionId: z.uuid(),
  actorUserId: slackId,
  expectedRevision: z.number().int().nonnegative(),
  adminUserIds: z.array(slackId).min(1),
  expiresAt: z.date(),
  status: z.enum(['editing', 'queued', 'saved', 'failed', 'cancelled']),
  attempt: z.number().int().nonnegative().default(0),
  operationKey: z.string().optional(),
  proposedAdminUserIds: z.array(slackId).min(1).optional(),
  error: z.string().optional(),
  createdAt: z.date().optional(),
  updatedAt: z.date().optional(),
});
const auditSchema = z.object({
  teamId: slackId,
  regionId: z.uuid(),
  draftId: z.uuid(),
  revision: z.number().int().positive(),
  actorUserId: slackId,
  committedAt: z.date(),
  before: z.array(slackId).min(1),
  after: z.array(slackId).min(1),
});

export async function provisionAdminSettingsIndexes(db: Db): Promise<void> {
  await db
    .collection('adminSettingsAudit')
    .createIndexes([{ key: { teamId: 1, regionId: 1, revision: 1 }, unique: true }]);
  // Keep expired drafts available for explicit expiry guidance; competition/audit history never expires.
  await db
    .collection('adminSettingsDrafts')
    .createIndexes([{ key: { teamId: 1, regionId: 1, actorUserId: 1, expiresAt: -1 } }]);
}

export type AdminSettingsDraft = z.infer<typeof draftSchema>;

export function assertAdminDraftEditable(draft: AdminSettingsDraft, now: Date): void {
  if (draft.status !== 'editing') throw new Error('ADMIN_DRAFT_CLOSED');
  if (draft.expiresAt <= now) throw new Error('ADMIN_DRAFT_EXPIRED');
}

export function createAdminSettingsProvider(
  db: Db,
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'requireAdmin' | 'withAdminCommit' | 'assertActive'
  >,
  now = () => new Date(),
) {
  const regions = db.collection<{
    _id: string;
    teamId: string;
    regionId: string;
    adminUserIds: string[];
    adminRevision?: number;
  }>('regions');
  const drafts = db.collection<AdminSettingsDraft>('adminSettingsDrafts');
  const scope = (c: WorkspaceContext) => ({ teamId: c.teamId, regionId: c.regionId });
  async function load(c: WorkspaceContext, session?: ClientSession) {
    await contexts.requireAdmin(c, session);
    return regionSchema.parse(await regions.findOne({ _id: c.teamId, ...scope(c) }, { session }));
  }
  async function get(c: WorkspaceContext, id: string, session?: ClientSession) {
    await contexts.requireAdmin(c, session);
    const raw = await drafts.findOne(
      { _id: z.uuid().parse(id), ...scope(c), actorUserId: c.actorUserId },
      { session },
    );
    if (!raw) throw new Error('ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN');
    return draftSchema.parse(raw);
  }

  async function latest(c: WorkspaceContext) {
    await contexts.assertActive(c);
    const raw = await drafts.findOne(
      { ...scope(c), actorUserId: c.actorUserId, status: { $in: ['queued', 'saved', 'failed'] } },
      { sort: { updatedAt: -1, createdAt: -1 } },
    );
    if (!raw) return undefined;
    const draft = draftSchema.parse(raw);
    if (draft.status === 'queued') {
      const job = await db
        .collection('operationalJobs')
        .findOne({ ...scope(c), operationKey: draft.operationKey }, { projection: { status: 1 } });
      if (!job || ['failed', 'uncertain', 'succeeded'].includes(String(job.status))) {
        await drafts.updateOne(
          {
            _id: draft._id,
            ...scope(c),
            actorUserId: c.actorUserId,
            operationKey: draft.operationKey,
            status: 'queued',
          },
          {
            $set: {
              status: 'failed',
              error:
                'The previous save did not complete. Reopen Manage admins and review the preserved proposal.',
              updatedAt: now(),
            },
          },
        );
        const current = await drafts.findOne({
          _id: draft._id,
          ...scope(c),
          actorUserId: c.actorUserId,
        });
        return current ? draftSchema.parse(current) : undefined;
      }
    }
    return draft;
  }
  function saving(draft: AdminSettingsDraft, operationKey?: string) {
    if (!operationKey) return assertAdminDraftEditable(draft, now());
    if (draft.status !== 'queued' || draft.operationKey !== operationKey)
      throw new Error('ADMIN_DRAFT_CLOSED');
  }
  async function prepareSelection(c: WorkspaceContext, input: unknown, members: MemberClient) {
    const proposed = validateAdminUserIds(input);
    await requireMember(c, c.actorUserId, members, contexts.assertActive);
    for (const userId of proposed) await requireMember(c, userId, members, contexts.assertActive);
    return proposed;
  }
  async function persistSelection(
    c: WorkspaceContext,
    id: string,
    input: unknown,
    expectedRevision: number,
    session: ClientSession,
  ) {
    const proposed = validateAdminUserIds(input);
    const current = await load(c, session);
    if (current.adminRevision !== expectedRevision) throw new Error('ADMIN_REVISION_CONFLICT');
    const result = await regions.updateOne(
      {
        _id: c.teamId,
        ...scope(c),
        ...(expectedRevision === 0
          ? { $or: [{ adminRevision: 0 }, { adminRevision: { $exists: false } }] }
          : { adminRevision: expectedRevision }),
      },
      { $set: { adminUserIds: proposed, adminRevision: current.adminRevision + 1 } },
      { session },
    );
    if (result.matchedCount !== 1) throw new Error('ADMIN_REVISION_CONFLICT');
    await db.collection('adminSettingsAudit').insertOne(
      auditSchema.parse({
        ...scope(c),
        draftId: id,
        revision: current.adminRevision + 1,
        actorUserId: c.actorUserId,
        committedAt: now(),
        before: current.adminUserIds,
        after: proposed,
      }),
      { session },
    );
    return { adminUserIds: proposed, adminRevision: current.adminRevision + 1 };
  }
  async function save(
    c: WorkspaceContext,
    id: string,
    input: unknown,
    members: MemberClient,
    operationKey?: string,
  ) {
    const proposed = validateAdminUserIds(input);
    const before = await get(c, id);
    saving(before, operationKey);
    await requireMember(c, c.actorUserId, members, contexts.assertActive);
    for (const userId of proposed) await requireMember(c, userId, members, contexts.assertActive);
    return contexts.withAdminCommit(c, async (session) => {
      const draft = await get(c, id, session);
      saving(draft, operationKey);
      const saved = await persistSelection(c, id, proposed, draft.expectedRevision, session);
      await drafts.updateOne(
        {
          _id: id,
          ...scope(c),
          actorUserId: c.actorUserId,
          status: operationKey ? 'queued' : 'editing',
        },
        {
          $set: { status: 'saved', adminUserIds: proposed, updatedAt: now() },
          $unset: { error: '' },
        },
        { session },
      );
      return saved;
    });
  }
  return {
    prepareSelection,
    persistSelection,
    load,
    get,
    save,
    async latestOutcome(c: WorkspaceContext): Promise<string | undefined> {
      const draft = await latest(c);
      if (draft?.status === 'saved') return 'Designated admins saved.';
      if (draft?.status === 'queued') return 'Admin settings save is pending.';
      if (draft?.status === 'failed')
        return `Admin settings were not saved. ${draft.error ?? 'Reopen Manage admins and review the proposal.'}`;
      return undefined;
    },
    async open(c: WorkspaceContext) {
      const current = await load(c);
      const last = await latest(c);
      if (last?.status === 'queued') throw new Error('ADMIN_SAVE_PENDING');
      const draft = draftSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        actorUserId: c.actorUserId,
        expectedRevision: current.adminRevision,
        adminUserIds:
          last?.status === 'failed'
            ? (last.proposedAdminUserIds ?? current.adminUserIds)
            : current.adminUserIds,
        ...(last?.status === 'failed' ? { error: last.error } : {}),
        createdAt: now(),
        updatedAt: now(),
        expiresAt: new Date(now().getTime() + 30 * 60_000),
        status: 'editing',
      });
      await drafts.insertOne(draft);
      return draft;
    },
    async queue(
      c: WorkspaceContext,
      id: string,
      input: unknown,
      enqueue: ReturnType<typeof createOperationRepository>['enqueue'],
    ) {
      const proposed = validateAdminUserIds(input);
      return contexts.withAdminCommit(c, async (session) => {
        const draft = await get(c, id, session);
        if (
          draft.status === 'queued' &&
          JSON.stringify(draft.proposedAdminUserIds) === JSON.stringify(proposed)
        )
          return draft;
        assertAdminDraftEditable(draft, now());
        const current = await load(c, session);
        if (current.adminRevision !== draft.expectedRevision)
          throw new Error('ADMIN_REVISION_CONFLICT');
        const operationKey = `admin-settings:${id}:${draft.attempt}`;
        const next = draftSchema.parse({
          ...draft,
          proposedAdminUserIds: proposed,
          status: 'queued',
          operationKey,
          attempt: draft.attempt + 1,
          updatedAt: now(),
        });
        const replacement = await drafts.replaceOne(
          { _id: id, ...scope(c), actorUserId: c.actorUserId, status: 'editing' },
          next,
          { session },
        );
        if (replacement.matchedCount !== 1) throw new Error('ADMIN_DRAFT_CLOSED');
        await enqueue(c, { operationKey, type: 'admin-settings-save', payloadRef: id }, session);
        return next;
      });
    },
    async forOperation(
      job: Pick<Operation, 'teamId' | 'regionId' | 'payloadRef' | 'operationKey'>,
    ) {
      const raw = await drafts.findOne({
        _id: z.uuid().parse(job.payloadRef),
        teamId: job.teamId,
        regionId: job.regionId,
        operationKey: job.operationKey,
      });
      if (!raw) throw new Error('ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN');
      return draftSchema.parse(raw);
    },
    async commit(c: WorkspaceContext, id: string, operationKey: string, members: MemberClient) {
      await contexts.assertActive(c);
      const raw = await drafts.findOne({
        _id: id,
        ...scope(c),
        actorUserId: c.actorUserId,
        operationKey,
      });
      if (!raw) throw new Error('ADMIN_DRAFT_NOT_FOUND_OR_FORBIDDEN');
      const draft = draftSchema.parse(raw);
      if (draft.status === 'saved' || draft.status === 'failed') return draft;
      try {
        await save(c, id, draft.proposedAdminUserIds, members, operationKey);
      } catch (error) {
        const receipt = await drafts.findOne({
          _id: id,
          ...scope(c),
          actorUserId: c.actorUserId,
          operationKey,
          status: 'saved',
        });
        if (receipt) return draftSchema.parse(receipt);
        throw error;
      }
      return draftSchema.parse(
        await drafts.findOne({ _id: id, ...scope(c), actorUserId: c.actorUserId, operationKey }),
      );
    },
    async fail(c: WorkspaceContext, id: string, operationKey: string, message: string) {
      await contexts.assertActive(c);
      await drafts.updateOne(
        { _id: id, ...scope(c), actorUserId: c.actorUserId, operationKey, status: 'queued' },
        { $set: { status: 'failed', error: message, updatedAt: now() } },
      );
    },
    async cancel(c: WorkspaceContext, id: string) {
      return contexts.withAdminCommit(c, async (session) => {
        const draft = await get(c, id, session);
        if (draft.status !== 'editing') return;
        await drafts.updateOne(
          { _id: id, ...scope(c), actorUserId: c.actorUserId, status: 'editing' },
          { $set: { status: 'cancelled' } },
          { session },
        );
      });
    },
  };
}
export type AdminSettingsProvider = ReturnType<typeof createAdminSettingsProvider>;
