import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { displayRegionalTimestamp } from '../../shared/date-format.ts';
import type { Season } from '../entry-ledger/season-repository.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import {
  assertWorkspaceContext,
  type createWorkspaceContextProvider,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import {
  type AutomationInput,
  automationInputSchema,
  localDate,
  nextOccurrence,
} from './automation-rules.ts';

export const automationSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  input: automationInputSchema,
  version: z.number().int().positive(),
  createdBy: z.string(),
  createdAt: z.date(),
  updatedBy: z.string(),
  updatedAt: z.date(),
  notBefore: z.date(),
  nextCheckAt: z.date(),
  lastDueAt: z.date().optional(),
  lastStatus: z.string().optional(),
});
export type ReportAutomation = z.infer<typeof automationSchema>;
export const automationRunSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  automationId: z.uuid(),
  version: z.number().int().positive(),
  occurrence: z.string().regex(/^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/),
  scheduledAt: z.date(),
  operationKey: z.string().min(1).max(200),
  createdAt: z.date(),
  late: z.boolean(),
  input: automationInputSchema,
  status: z.enum(['queued', 'deferred', 'sent', 'skipped', 'failed', 'uncertain']),
  messageTs: z
    .string()
    .regex(/^\d+\.\d+$/)
    .optional(),
  resultCode: z.string().optional(),
  snapshot: z
    .object({
      readId: z.uuid(),
      generationId: z.string(),
      seasonVersion: z.number().int(),
      mutationFence: z.number().int(),
      generatedAt: z.date(),
      renderHash: z.string().length(64),
    })
    .optional(),
  finishedAt: z.date().optional(),
});
export type AutomationRun = z.infer<typeof automationRunSchema>;
export async function provisionAutomationIndexes(db: Db) {
  await db
    .collection('reportAutomations')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, _id: 1 }, unique: true },
      { key: { 'input.state': 1, nextCheckAt: 1 } },
    ]);
  await db
    .collection('reportAutomationRuns')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, automationId: 1, occurrence: 1 }, unique: true },
      { key: { teamId: 1, regionId: 1, automationId: 1, scheduledAt: -1 } },
      { key: { teamId: 1, regionId: 1, scheduledAt: -1 } },
    ]);
  await db
    .collection('reportAutomationAudit')
    .createIndexes([
      { key: { teamId: 1, regionId: 1, automationId: 1, version: 1 }, unique: true },
    ]);
}
export function automationScope(c: WorkspaceContext) {
  assertWorkspaceContext(c);
  return { teamId: c.teamId, regionId: c.regionId };
}
export function validateAutomation(
  input: unknown,
  config: ReadyConfiguration,
  seasons: readonly Season[],
  now: Date,
) {
  const value = automationInputSchema.parse(input);
  const season = seasons.find((s) => s.seasonId === value.seasonId);
  if (!season || value.timezone !== config.timezone || season.timezone !== value.timezone)
    throw new Error('AUTOMATION_SEASON_OR_TIMEZONE_INVALID');
  if (value.state === 'enabled' && localDate(now, value.timezone) > season.endDate)
    throw new Error('AUTOMATION_SEASON_ENDED');
  for (const section of value.sections)
    if (section.aoId && !config.aos.some((a) => a.aoId === section.aoId))
      throw new Error('REPORT_AO_UNKNOWN');
  return { value, season };
}
export function reactivatedAutomationState(
  state: ReportAutomation['input']['state'],
  action: 'resume' | 'unarchive',
): 'enabled' | 'paused' {
  if (state !== (action === 'resume' ? 'paused' : 'archived'))
    throw new Error('AUTOMATION_VERSION_CONFLICT');
  return action === 'resume' ? 'enabled' : 'paused';
}

export function createAutomationStore(options: {
  db: Db;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'requireAdmin' | 'withAdminCommit'
  >;
  catalog(c: WorkspaceContext): Promise<{ config: ReadyConfiguration; seasons: Season[] }>;
  authorize(c: WorkspaceContext, channelId: string): Promise<unknown>;
  validatePreview(c: WorkspaceContext, input: AutomationInput): Promise<{ readId: string }>;
  fence(
    c: WorkspaceContext,
    readId: string,
    revision: number,
    session: ClientSession,
  ): Promise<void>;
  now?: () => Date;
}) {
  const definitions = options.db.collection<ReportAutomation>('reportAutomations');
  const now = options.now ?? (() => new Date());
  async function get(c: WorkspaceContext, id: string) {
    await options.contexts.requireAdmin(c);
    const row = await definitions.findOne({ ...automationScope(c), _id: z.uuid().parse(id) });
    if (!row) throw new Error('AUTOMATION_NOT_FOUND');
    return automationSchema.parse(row);
  }
  async function commit(
    c: WorkspaceContext,
    id: string,
    value: AutomationInput,
    version: number,
    fence?: (session: ClientSession) => Promise<void>,
    operationKey?: string,
  ) {
    return options.contexts.withAdminCommit(c, async (session) => {
      const scope = automationScope(c);
      const receipts = options.db.collection<{
        _id: string;
        fingerprint: string;
        row: ReportAutomation;
      }>('reportAutomationSaves');
      const receiptId = `${c.teamId}:${c.regionId}:${operationKey}`;
      const fingerprint = JSON.stringify({ id, value, version });
      if (operationKey) {
        const prior = await receipts.findOne({ _id: receiptId }, { session });
        if (prior) {
          if (prior.fingerprint !== fingerprint) throw new Error('AUTOMATION_VERSION_CONFLICT');
          return automationSchema.parse(prior.row);
        }
      }
      await fence?.(session);
      const old = await definitions.findOne({ ...scope, _id: id }, { session });
      if ((old?.version ?? 0) !== version) throw new Error('AUTOMATION_VERSION_CONFLICT');
      if (
        value.state !== 'archived' &&
        (!old || old.input.state === 'archived') &&
        (await definitions.countDocuments(
          { ...scope, 'input.state': { $ne: 'archived' } },
          { session },
        )) >= 40
      )
        throw new Error('AUTOMATION_LIST_FULL');
      const row = automationSchema.parse({
        _id: id,
        ...scope,
        input: value,
        version: version + 1,
        createdBy: old?.createdBy ?? c.actorUserId,
        createdAt: old?.createdAt ?? now(),
        updatedBy: c.actorUserId,
        updatedAt: now(),
        notBefore: now(),
        nextCheckAt: now(),
      });
      await definitions.replaceOne({ ...scope, _id: id }, row, { upsert: !old, session });
      await options.db.collection('reportAutomationAudit').insertOne(
        {
          ...scope,
          automationId: id,
          version: row.version,
          actorUserId: c.actorUserId,
          at: now(),
          before: old,
          after: row,
        },
        { session },
      );
      if (operationKey) await receipts.insertOne({ _id: receiptId, fingerprint, row }, { session });
      return row;
    });
  }
  async function save(
    c: WorkspaceContext,
    id: string,
    raw: unknown,
    version: number,
    operationKey?: string,
  ) {
    await options.contexts.requireAdmin(c);
    id = z.uuid().parse(id);
    if (operationKey) {
      const prior = await options.db
        .collection<{ _id: string; fingerprint: string; row: ReportAutomation }>(
          'reportAutomationSaves',
        )
        .findOne({ _id: `${c.teamId}:${c.regionId}:${operationKey}` });
      if (prior) {
        if (
          prior.fingerprint !==
          JSON.stringify({ id, value: automationInputSchema.parse(raw), version })
        )
          throw new Error('AUTOMATION_VERSION_CONFLICT');
        return { row: automationSchema.parse(prior.row), next: undefined };
      }
    }
    const { config, seasons } = await options.catalog(c);
    const { value, season } = validateAutomation(raw, config, seasons, now());
    if (!version && localDate(now(), value.timezone) > season.endDate)
      throw new Error('AUTOMATION_SEASON_ENDED');
    await options.authorize(c, value.channelId);
    const preview = await options.validatePreview(c, value);
    const row = await commit(
      c,
      id,
      value,
      version,
      (session) => options.fence(c, preview.readId, config.revision, session),
      operationKey,
    );
    return { row, next: nextOccurrence(value, season, now()) };
  }
  return {
    get,
    catalog: options.catalog,
    async latestRuns(c: WorkspaceContext) {
      await options.contexts.requireAdmin(c);
      const rows = await options.db
        .collection('reportAutomationRuns')
        .aggregate([
          { $match: automationScope(c) },
          { $sort: { scheduledAt: -1 } },
          { $group: { _id: '$automationId', run: { $first: '$$ROOT' } } },
          { $limit: 5001 },
        ])
        .toArray();
      if (rows.length > 5000) throw new Error('AUTOMATION_HISTORY_TOO_LARGE');
      return rows.map((r) => automationRunSchema.parse(r.run));
    },
    async seasonImpact(
      c: WorkspaceContext,
      seasonId: string,
      bounds: { startDate: string; endDate: string },
      session: ClientSession,
    ) {
      await options.contexts.requireAdmin(c, session);
      const rows = (
        await definitions
          .find(
            {
              ...automationScope(c),
              'input.seasonId': seasonId,
              'input.state': { $ne: 'archived' },
            },
            { session },
          )
          .toArray()
      ).map((r) => automationSchema.parse(r));
      if (!rows.length) return 'No scheduled reports are bound to this season.';
      const ids = rows.map((r) => r._id);
      const invalidated = await options.db.collection('reportAutomationRuns').countDocuments(
        {
          ...automationScope(c),
          automationId: { $in: ids },
          status: { $in: ['queued', 'deferred'] },
          $or: [
            { occurrence: { $lt: `${bounds.startDate}T00:00` } },
            { occurrence: { $gt: `${bounds.endDate}T23:59` } },
          ],
        },
        { session },
      );
      return (
        `${rows.length} scheduled reports use these revised dates. ${invalidated} pending occurrences fall outside the interval and cannot initiate a post. Paused schedules stay paused; enabled schedules may resume within an extended season.\n` +
        rows
          .map((r) => {
            const next =
              r.input.state === 'enabled' ? nextOccurrence(r.input, bounds, now()) : undefined;
            return `${r.input.name}: ${r.input.state}${next ? ` · next ${displayRegionalTimestamp(next.at, r.input.timezone)}` : ' · no eligible next run'}`;
          })
          .join('\n')
      );
    },
    async list(c: WorkspaceContext, showArchived = false) {
      await options.contexts.requireAdmin(c);
      return (
        await definitions
          .find({
            ...automationScope(c),
            ...(showArchived ? {} : { 'input.state': { $ne: 'archived' } }),
          })
          .sort({ createdAt: 1, _id: 1 })
          .toArray()
      ).map((x) => automationSchema.parse(x));
    },
    save,
    async stop(c: WorkspaceContext, id: string, version: number, state: 'paused' | 'archived') {
      const old = await get(c, id);
      return commit(c, id, { ...old.input, state }, version);
    },
    async reactivate(
      c: WorkspaceContext,
      id: string,
      version: number,
      action: 'resume' | 'unarchive',
    ) {
      const old = await get(c, id);
      const state = reactivatedAutomationState(old.input.state, action);
      if (action === 'resume') return (await save(c, id, { ...old.input, state }, version)).row;
      // Restoring never enables delivery, and remains possible when setup/channel access is broken.
      return commit(c, id, { ...old.input, state }, version);
    },
    async history(c: WorkspaceContext, id: string) {
      await get(c, id);
      const rows = await options.db
        .collection('reportAutomationRuns')
        .find({
          ...automationScope(c),
          automationId: id,
        })
        .sort({ scheduledAt: -1 })
        .limit(5001)
        .toArray();
      if (rows.length > 5000) throw new Error('AUTOMATION_HISTORY_TOO_LARGE');
      return rows.map((r) => automationRunSchema.parse(r));
    },
  };
}
export type AutomationStore = ReturnType<typeof createAutomationStore>;
