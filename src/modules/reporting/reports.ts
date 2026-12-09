import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { z } from 'zod';
import type { LedgerReportReads } from '../entry-ledger/report-reads.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { buildCompetitionReport, type ReportQuery, type ReportRow } from './competition.ts';
import { createReportLabels, type LabelLookup, safeReportLabel } from './labels.ts';
import { regionLocalDate, selectReportSeason } from './season-selector.ts';
import { contextSchema } from './snapshots.ts';

const querySchema = z.object({
  type: z.enum(['leaderboard', 'cold', 'aos', 'ao', 'me']),
  selector: z.string().optional(),
  aoSelector: z.string().optional(),
});
const rowSchema = z.object({
  id: z.string(),
  label: z.string(),
  points: z.number().int().nonnegative().safe(),
  days: z.number().int().nonnegative(),
  attendanceCount: z.number().int().nonnegative(),
  cold: z.number().int().nonnegative(),
  rank: z.number().int().nonnegative(),
  regionalPoints: z.number().int().nonnegative().safe(),
  detail: z.string().optional(),
  url: z.url().optional(),
});
const snapshotSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  readId: z.uuid(),
  expiresAt: z.date(),
  query: querySchema,
  context: contextSchema,
  channelId: z.string().optional(),
  rows: z.array(rowSchema).max(10000),
  personal: rowSchema.extend({ remaining: z.number().int().nonnegative() }).optional(),
  aoTotal: z.number().int().nonnegative().safe().optional(),
  aoLabel: z.string().optional(),
  entryCount: z.number().int().nonnegative(),
});
const pageSchema = z.object({
  _id: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  reportId: z.uuid(),
  offset: z.number().int().nonnegative(),
  expiresAt: z.date(),
  links: z.record(z.string(), z.url()).optional(),
});
export type CompetitionPage = {
  pageId: string;
  reportId: string;
  query: ReportQuery;
  context: z.infer<typeof contextSchema>;
  rows: (ReportRow & { url?: string })[];
  personal?: ReportRow & { remaining: number };
  aoTotal?: number;
  aoLabel?: string;
  start: number;
  end: number;
  total: number;
  entryCount: number;
  shareable: boolean;
  channelId?: string;
  previous?: string;
  next?: string;
};
export async function provisionCompetitionReportIndexes(db: Db) {
  for (const name of ['competitionReportSnapshots', 'competitionReportPages', 'reportShareIntents'])
    await db.collection(name).createIndexes([{ key: { expiresAt: 1 }, expireAfterSeconds: 0 }]);
}
export function createCompetitionReports(options: {
  db: Db;
  ledger: LedgerReportReads;
  lookupLabels?: LabelLookup;
  now?: () => Date;
  entryLink?(c: WorkspaceContext, id: string): Promise<string | undefined>;
}) {
  const snapshots = options.db.collection<z.infer<typeof snapshotSchema>>(
    'competitionReportSnapshots',
  );
  const pages = options.db.collection<z.infer<typeof pageSchema>>('competitionReportPages');
  const labels = createReportLabels(options.db, options.lookupLabels);
  const now = options.now ?? (() => new Date());
  const scope = (c: WorkspaceContext) => {
    assertWorkspaceContext(c);
    return { teamId: c.teamId, regionId: c.regionId, actorUserId: c.actorUserId };
  };
  async function current(c: WorkspaceContext, id: string, share = false, refresh = false) {
    const raw = await snapshots.findOne({
      _id: z.uuid().parse(id),
      ...scope(c),
      expiresAt: { $gt: now() },
    });
    if (!raw) throw new Error('REPORT_REFRESH_REQUIRED');
    const s = snapshotSchema.parse(raw);
    if (!refresh) await options.ledger.assertCurrent(c, s.readId, share);
    return s;
  }
  async function reference(c: WorkspaceContext, s: z.infer<typeof snapshotSchema>, offset: number) {
    const p = pageSchema.parse({
      _id: randomUUID(),
      ...scope(c),
      reportId: s._id,
      offset,
      expiresAt: s.expiresAt,
    });
    await pages.insertOne(p);
    return p._id;
  }
  async function show(
    c: WorkspaceContext,
    s: z.infer<typeof snapshotSchema>,
    p: z.infer<typeof pageSchema>,
  ): Promise<CompetitionPage> {
    const rows = s.rows.slice(p.offset, p.offset + 20);
    if (s.query.type === 'me') {
      if (!p.links) {
        const links: Record<string, string> = {};
        if (options.entryLink)
          for (const row of rows) {
            try {
              const url = await options.entryLink(c, row.id);
              if (url) links[row.id] = url;
            } catch {
              /* No accessible saved summary. */
            }
          }
        await pages.updateOne(
          { _id: p._id, ...scope(c), links: { $exists: false } },
          { $set: { links } },
        );
        const stored = await pages.findOne({ _id: p._id, ...scope(c) });
        if (!stored) throw new Error('REPORT_REFRESH_REQUIRED');
        p = pageSchema.parse(stored);
      }
      for (const row of rows) if (p.links?.[row.id]) row.url = p.links[row.id];
    }
    return {
      pageId: p._id,
      reportId: s._id,
      query: s.query,
      context: s.context,
      rows,
      personal: s.personal,
      aoTotal: s.aoTotal,
      aoLabel: s.aoLabel,
      start: rows.length ? p.offset + 1 : 0,
      end: p.offset + rows.length,
      total: s.rows.length,
      entryCount: s.entryCount,
      channelId: s.channelId,
      shareable: !!s.channelId && !s.context.pending,
      ...(p.offset > 0 ? { previous: await reference(c, s, Math.max(0, p.offset - 20)) } : {}),
      ...(p.offset + 20 < s.rows.length ? { next: await reference(c, s, p.offset + 20) } : {}),
    };
  }
  return {
    async create(c: WorkspaceContext, query: ReportQuery, channelId?: string) {
      scope(c);
      query = querySchema.parse(query);
      if (channelId)
        z.string()
          .regex(/^C[A-Z0-9]+$/)
          .parse(channelId);
      const source = await options.ledger.read(c, (seasons, tz, date) =>
        selectReportSeason(seasons, regionLocalDate(date, tz), query.selector),
      );
      let ao: (typeof source.aos)[number] | undefined;
      if (query.aoSelector) {
        const selector = query.aoSelector.toLowerCase();
        const matches = source.aos.filter(
          (a) =>
            a.aoId === query.aoSelector ||
            a.name.toLowerCase() === selector ||
            a.name.toLowerCase().replace(/\s+/g, '-') === selector ||
            a.channelId === query.aoSelector,
        );
        if (matches.length !== 1) throw new Error('REPORT_AO_UNKNOWN');
        ao = matches[0];
      }
      if (query.type === 'ao' && !ao) throw new Error('REPORT_AO_UNKNOWN');
      const resolved = await labels(c, [...new Set(source.facts.flatMap((f) => f.userIds))]);
      const aoLabels = new Map(source.aos.map((a) => [a.aoId, safeReportLabel(a.name)]));
      const built = buildCompetitionReport(
        query.type,
        source.facts,
        new Map(resolved.map((l) => [l.userId, `${l.label}${l.inactive ? ' (inactive)' : ''}`])),
        c.actorUserId,
        ao?.aoId,
        aoLabels,
      );
      await options.ledger.assertCurrent(c, source.readId);
      const s = snapshotSchema.parse({
        _id: randomUUID(),
        ...scope(c),
        readId: source.readId,
        expiresAt: source.expiresAt,
        query: { ...query, selector: source.context.season.selector },
        context: source.context,
        ...built,
        ...(ao ? { aoLabel: aoLabels.get(ao.aoId) } : {}),
        ...(channelId ? { channelId } : {}),
        entryCount: source.entryCount,
      });
      await snapshots.insertOne(s);
      const id = await reference(c, s, 0);
      return this.get(c, id);
    },
    async get(c: WorkspaceContext, pageId: string, share = false): Promise<CompetitionPage> {
      const raw = await pages.findOne({
        _id: z.uuid().parse(pageId),
        ...scope(c),
        expiresAt: { $gt: now() },
      });
      if (!raw) throw new Error('REPORT_REFRESH_REQUIRED');
      const p = pageSchema.parse(raw);
      const s = await current(c, p.reportId, share);
      return show(c, s, p);
    },
    async refresh(c: WorkspaceContext, pageId: string) {
      const raw = await pages.findOne({
        _id: z.uuid().parse(pageId),
        ...scope(c),
        expiresAt: { $gt: now() },
      });
      if (!raw) throw new Error('REPORT_REFRESH_REQUIRED');
      const p = pageSchema.parse(raw);
      // Refresh reads only the old actor-bound query, then generates a new consistent snapshot.
      const s = await current(c, p.reportId, false, true);
      return this.create(c, s.query, s.channelId);
    },
  };
}
export type CompetitionReports = ReturnType<typeof createCompetitionReports>;
