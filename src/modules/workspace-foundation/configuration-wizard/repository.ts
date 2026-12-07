import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { assertWorkspaceContext, type WorkspaceContext } from '../context.ts';
import { type Wizard, wizardSchema } from './model.ts';
export const configurationDraftSchema = wizardSchema.extend({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  version: z.number().int().positive(),
  status: z.enum(['editing', 'queued', 'saved', 'cancelled']),
  expiresAt: z.date(),
  actionStartedAt: z.date().optional(),
  viewId: z.string().optional(),
  operationKey: z.string().optional(),
  error: z.string().optional(),
});
export type ConfigurationDraft = z.infer<typeof configurationDraftSchema>;
export function createWizardRepository(db: Db) {
  const drafts = db.collection<ConfigurationDraft>('configurationDrafts');
  const scope = (c: WorkspaceContext, id: string) => {
    assertWorkspaceContext(c);
    z.uuid().parse(id);
    return { _id: id, teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  return {
    async create(c: WorkspaceContext, wizard: Wizard, expiresAt: Date) {
      const draft = configurationDraftSchema.parse({
        ...wizard,
        ...scope(c, randomUUID()),
        version: 1,
        status: 'editing',
        expiresAt,
      });
      await drafts.insertOne(draft, { ignoreUndefined: true });
      return draft;
    },
    async get(c: WorkspaceContext, id: string, session?: ClientSession) {
      const raw = await drafts.findOne(scope(c, id), { session });
      if (!raw) throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
      return configurationDraftSchema.parse(raw);
    },
    async forOperation(job: {
      teamId: string;
      regionId: string;
      payloadRef: string;
      operationKey: string;
    }) {
      z.uuid().parse(job.payloadRef);
      const raw = await drafts.findOne({
        _id: job.payloadRef,
        teamId: job.teamId,
        regionId: job.regionId,
        operationKey: job.operationKey,
      });
      if (!raw) throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
      return configurationDraftSchema.parse(raw);
    },
    async editingDraft(
      c: WorkspaceContext,
      group: NonNullable<Wizard['group']>,
      seasonId: string | undefined,
      now: Date,
    ) {
      assertWorkspaceContext(c);
      const raw = await drafts.findOne(
        {
          teamId: c.teamId,
          regionId: c.regionId,
          actorUserId: c.actorUserId,
          mode: 'standalone',
          status: 'editing',
          group,
          ...(seasonId
            ? { selectedSeasonId: z.uuid().parse(seasonId) }
            : { selectedSeasonId: { $exists: false } }),
          expiresAt: { $gt: now },
        },
        { sort: { expiresAt: -1, _id: -1 } },
      );
      return raw ? configurationDraftSchema.parse(raw) : undefined;
    },
    async scoringDraft(c: WorkspaceContext, seasonId: string, now: Date) {
      assertWorkspaceContext(c);
      const raw = await drafts.findOne(
        {
          teamId: c.teamId,
          regionId: c.regionId,
          actorUserId: c.actorUserId,
          selectedSeasonId: z.uuid().parse(seasonId),
          mode: 'standalone',
          status: 'editing',
          'route.step': { $in: ['scoring', 'band-editor'] },
          expiresAt: { $gt: now },
        },
        { sort: { expiresAt: -1, _id: -1 } },
      );
      return raw ? configurationDraftSchema.parse(raw) : undefined;
    },
    async latest(c: WorkspaceContext) {
      assertWorkspaceContext(c);
      const raw = await drafts
        .find({ teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId })
        .sort({ expiresAt: -1 })
        .limit(1)
        .next();
      return raw ? configurationDraftSchema.parse(raw) : undefined;
    },
    async operationState(c: WorkspaceContext, draft: ConfigurationDraft) {
      assertWorkspaceContext(c);
      if (
        draft.teamId !== c.teamId ||
        draft.regionId !== c.regionId ||
        draft.actorUserId !== c.actorUserId
      )
        throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
      const raw = await db
        .collection('operationalJobs')
        .findOne(
          { teamId: c.teamId, regionId: c.regionId, operationKey: draft.operationKey },
          { projection: { status: 1 } },
        );
      return raw
        ? z
            .enum(['pending', 'leased', 'sending', 'succeeded', 'failed', 'uncertain'])
            .parse(raw.status)
        : ('missing' as const);
    },
    async replace(
      c: WorkspaceContext,
      before: ConfigurationDraft,
      after: ConfigurationDraft,
      session?: ClientSession,
    ) {
      const next = configurationDraftSchema.parse(after);
      const r = await drafts.replaceOne(
        { ...scope(c, before._id), version: before.version, status: before.status },
        next,
        { session, ignoreUndefined: true },
      );
      if (r.matchedCount !== 1) throw new Error('DRAFT_VERSION_CONFLICT');
      return next;
    },
  };
}
export type WizardRepository = ReturnType<typeof createWizardRepository>;
