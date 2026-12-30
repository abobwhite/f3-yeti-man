import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { challengeThresholdSchema } from '../../shared/challenge-threshold.ts';
import { type LedgerReportReads, reportPaxMetricSchema } from '../entry-ledger/report-reads.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { createReportLabels, type LabelLookup } from './labels.ts';
import { regionLocalDate, selectReportSeason } from './season-selector.ts';

const rowSchema = reportPaxMetricSchema.extend({
  label: z.string().min(1).max(80),
  inactive: z.boolean(),
  rank: z.number().int().positive(),
});
export const contextSchema = z.object({
  regionName: z.string(),
  timezone: z.string(),
  season: z.object({
    seasonId: z.uuid(),
    selector: z.string(),
    label: z.string(),
    startDate: z.iso.date(),
    endDate: z.iso.date(),
    completionThreshold: challengeThresholdSchema.optional(),
    locked: z.boolean(),
    version: z.number().int(),
    mutationFence: z.number().int(),
  }),
  generatedAt: z.date(),
  generationId: z.string(),
  policies: z.array(
    z.object({ scoringPolicyId: z.uuid(), scoringPolicyRevision: z.number().int().positive() }),
  ),
  pending: z.boolean(),
});
const snapshotSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  query: z.literal('pax-points'),
  readId: z.uuid(),
  expiresAt: z.date(),
  context: contextSchema,
  entryCount: z.number().int().nonnegative(),
  pageSize: z.number().int().min(1).max(20),
  rows: z.array(rowSchema).max(10_000),
});
const cursorSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  reportId: z.uuid(),
  seasonId: z.uuid(),
  query: z.literal('pax-points'),
  offset: z.number().int().nonnegative(),
  expiresAt: z.date(),
});

export function rankReportRows(rows: Omit<z.infer<typeof rowSchema>, 'rank'>[]) {
  const sorted = [...rows].sort(
    (a, b) =>
      b.points - a.points ||
      b.qualifyingDays - a.qualifyingDays ||
      a.label.localeCompare(b.label) ||
      a.userId.localeCompare(b.userId),
  );
  let rank = 0;
  return sorted.map((row, i) => {
    const before = sorted[i - 1];
    if (!before || before.points !== row.points || before.qualifyingDays !== row.qualifyingDays)
      rank = i + 1;
    return { ...row, rank };
  });
}

export async function provisionReportIndexes(db: Db) {
  for (const collection of ['reportSnapshots', 'reportPageCursors'])
    await db
      .collection(collection)
      .createIndexes([{ key: { expiresAt: 1 }, expireAfterSeconds: 0 }]);
}

export function createReportSnapshots({
  db,
  ledger,
  lookupLabels,
  now = () => new Date(),
}: {
  db: Db;
  ledger: LedgerReportReads;
  lookupLabels?: LabelLookup;
  now?: () => Date;
}) {
  const snapshots = db.collection<z.infer<typeof snapshotSchema>>('reportSnapshots');
  const cursors = db.collection<z.infer<typeof cursorSchema>>('reportPageCursors');
  const labels = createReportLabels(db, lookupLabels);
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  async function current(c: WorkspaceContext, reportId: string, forShare = false) {
    const raw = await snapshots.findOne({
      _id: z.uuid().parse(reportId),
      ...scope(c),
      expiresAt: { $gt: now() },
    });
    if (!raw) throw new Error('REPORT_REFRESH_REQUIRED');
    const snapshot = snapshotSchema.parse(raw);
    await ledger.assertCurrent(c, snapshot.readId, forShare);
    return snapshot;
  }
  async function page(
    c: WorkspaceContext,
    snapshot: z.infer<typeof snapshotSchema>,
    offset: number,
  ) {
    const rows = snapshot.rows.slice(offset, offset + snapshot.pageSize);
    let nextCursor: string | undefined;
    if (offset + rows.length < snapshot.rows.length) {
      const cursor = cursorSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        reportId: snapshot._id,
        seasonId: snapshot.context.season.seasonId,
        query: snapshot.query,
        offset: offset + rows.length,
        expiresAt: snapshot.expiresAt,
      });
      await cursors.insertOne(cursor);
      nextCursor = cursor._id;
    }
    return {
      reportId: snapshot._id,
      query: snapshot.query,
      context: snapshot.context,
      rows,
      total: snapshot.rows.length,
      start: rows.length ? offset + 1 : 0,
      end: offset + rows.length,
      entryCount: snapshot.entryCount,
      nextCursor,
      expiresAt: snapshot.expiresAt,
      shareable: !snapshot.context.pending,
      warnings: snapshot.context.pending
        ? [
            'Scoring update in progress — showing the last complete generation. Refresh and review before sharing.',
          ]
        : [],
    };
  }
  return {
    async create(c: WorkspaceContext, input: { selector?: string; pageSize?: number } = {}) {
      scope(c);
      const parsed = z
        .object({
          selector: z
            .string()
            .regex(/^[a-z0-9][a-z0-9-]{0,62}$/)
            .optional(),
          pageSize: z.number().int().min(1).max(20).default(20),
        })
        .parse(input);
      const source = await ledger.read(c, (seasons, timezone, timestamp) =>
        selectReportSeason(seasons, regionLocalDate(timestamp, timezone), parsed.selector),
      );
      const resolved = new Map(
        (
          await labels(
            c,
            source.rows.map((row) => row.userId),
          )
        ).map((item) => [item.userId, item]),
      );
      const rows = rankReportRows(
        source.rows.map((row) => ({
          ...row,
          label: resolved.get(row.userId)?.label ?? row.userId,
          inactive: resolved.get(row.userId)?.inactive ?? false,
        })),
      );
      await ledger.assertCurrent(c, source.readId);
      const snapshot = snapshotSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        query: 'pax-points',
        readId: source.readId,
        expiresAt: source.expiresAt,
        context: source.context,
        entryCount: source.entryCount,
        pageSize: parsed.pageSize,
        rows,
      });
      await snapshots.insertOne(snapshot);
      return page(c, snapshot, 0);
    },
    async page(c: WorkspaceContext, reportId: string, cursorId: string) {
      const snapshot = await current(c, reportId);
      const raw = await cursors.findOne({
        _id: z.uuid().parse(cursorId),
        ...scope(c),
        reportId: snapshot._id,
        seasonId: snapshot.context.season.seasonId,
        query: snapshot.query,
        expiresAt: { $gt: now() },
      });
      if (!raw) throw new Error('REPORT_REFRESH_REQUIRED');
      return page(c, snapshot, cursorSchema.parse(raw).offset);
    },
    async assertCurrent(c: WorkspaceContext, reportId: string, forShare = true) {
      const snapshot = await current(c, reportId, forShare);
      return { readId: snapshot.readId, context: snapshot.context };
    },
  };
}
