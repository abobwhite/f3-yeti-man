import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import { assertWorkspaceContext, type WorkspaceContext } from '../workspace-foundation/context.ts';
import { type Entry, entrySchema } from './entry-repository.ts';
import { createPublishedReads } from './published-reads.ts';
import { publishedEntries } from './published-scores.ts';
import { type ReportFact, reportFact } from './report-facts.ts';
import { type Season, seasonSchema } from './season-repository.ts';

export const reportPaxMetricSchema = z.object({
  userId: z.string().regex(/^[A-Z][A-Z0-9]+$/),
  points: z.number().int().nonnegative().safe(),
  qualifyingDays: z.number().int().nonnegative(),
  attendanceCount: z.number().int().positive(),
});
export type ReportPaxMetric = z.infer<typeof reportPaxMetricSchema>;
export function createReportMetrics() {
  const participants = new Map<string, { points: number; days: Set<string>; count: number }>();
  return {
    add(entry: Entry) {
      for (const userId of new Set(entry.paxUserIds)) {
        const metric = participants.get(userId) ?? { points: 0, days: new Set<string>(), count: 0 };
        metric.points += entry.pointsPerPax;
        metric.count++;
        if (entry.pointsPerPax > 0) metric.days.add(entry.workoutReference.localDate);
        participants.set(userId, metric);
        if (participants.size > 10_000) throw new Error('REPORT_TOO_LARGE');
      }
    },
    rows() {
      return [...participants].map(([userId, m]) =>
        reportPaxMetricSchema.parse({
          userId,
          points: m.points,
          qualifyingDays: m.days.size,
          attendanceCount: m.count,
        }),
      );
    },
  };
}
const receiptSchema = z.object({
  _id: z.uuid(),
  readId: z.uuid(),
  teamId: z.string(),
  regionId: z.uuid(),
  actorUserId: z.string(),
  seasonId: z.uuid(),
  seasonVersion: z.number().int().positive(),
  mutationFence: z.number().int().nonnegative(),
  generationId: z.string().min(1),
  pendingOperationId: z.uuid().optional(),
  limit: z.literal(20),
  expiresAt: z.date(),
});
type Dependencies = {
  db: Db;
  client: MongoClient;
  authorize(c: WorkspaceContext): Promise<unknown>;
  readConfigured(c: WorkspaceContext, session: ClientSession): Promise<ReadyConfiguration>;
  now?: () => Date;
};
type SeasonResolver = (seasons: readonly Season[], timezone: string, generatedAt: Date) => Season;

/** Ledger owns predicates, published score resolution and one committed view for all metrics. */
export function createLedgerReportReads({
  db,
  client,
  authorize,
  readConfigured,
  now = () => new Date(),
}: Dependencies) {
  const current = createPublishedReads(
    db,
    client,
    async (c, session) => {
      if (!session) throw new Error('REPORT_SNAPSHOT_REQUIRED');
      await readConfigured(c, session);
    },
    now,
  );
  return {
    /** Serialize report request initiation with season edits and score publication. */
    async fenceRead(c: WorkspaceContext, readId: string, session: ClientSession) {
      assertWorkspaceContext(c);
      const raw = await db.collection<z.infer<typeof receiptSchema>>('ledgerReadCursors').findOne(
        {
          _id: z.uuid().parse(readId),
          teamId: c.teamId,
          regionId: c.regionId,
          actorUserId: c.actorUserId,
          expiresAt: { $gt: now() },
        },
        { session },
      );
      if (!raw) throw new Error('READ_REFRESH_REQUIRED');
      const receipt = receiptSchema.parse(raw);
      if (receipt.pendingOperationId) throw new Error('SCORING_UPDATE_IN_PROGRESS');
      const result = await db.collection('seasons').updateOne(
        {
          teamId: c.teamId,
          regionId: c.regionId,
          seasonId: receipt.seasonId,
          version: receipt.seasonVersion,
          mutationFence: receipt.mutationFence,
          ...(receipt.generationId === 'legacy'
            ? { publishedScoring: { $exists: false } }
            : { 'publishedScoring.generationId': receipt.generationId }),
          pendingScoringOperationId: { $exists: false },
        },
        { $inc: { reportFence: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) throw new Error('READ_REFRESH_REQUIRED');
    },
    async read(c: WorkspaceContext, resolveSeason: SeasonResolver) {
      assertWorkspaceContext(c);
      await authorize(c);
      const session = client.startSession();
      try {
        return await session.withTransaction(
          async () => {
            const config = await readConfigured(c, session);
            const generatedAt = now();
            const scope = { teamId: c.teamId, regionId: c.regionId };
            const configured = await db
              .collection('seasons')
              .find(scope, { session })
              .limit(501)
              .toArray();
            if (configured.length > 500) throw new Error('REPORT_TOO_LARGE');
            const seasons = configured.map((raw) => seasonSchema.parse(raw));
            const selected = resolveSeason(seasons, config.timezone, generatedAt);
            const season = seasons.find((s) => s.seasonId === selected.seasonId);
            if (!season) throw new Error('REPORT_SEASON_UNKNOWN');
            const metrics = createReportMetrics();
            const policies = new Map<
              string,
              { scoringPolicyId: string; scoringPolicyRevision: number }
            >();
            let count = 0;
            const facts: ReportFact[] = [];
            async function add(batch: Entry[]) {
              for (const entry of await publishedEntries(db, batch, session)) {
                policies.set(entry.scoringPolicyId, {
                  scoringPolicyId: entry.scoringPolicyId,
                  scoringPolicyRevision: entry.scoringPolicyRevision,
                });
                metrics.add(entry);
                facts.push(reportFact(entry));
              }
            }
            const cursor = db
              .collection('entries')
              .find({ ...scope, seasonId: season.seasonId, status: 'active' }, { session })
              .sort({ entryId: 1 })
              .limit(10_001)
              .batchSize(200);
            let batch: Entry[] = [];
            try {
              for await (const raw of cursor) {
                if (++count > 10_000) throw new Error('REPORT_TOO_LARGE');
                batch.push(entrySchema.parse(raw));
                if (batch.length === 200) {
                  await add(batch);
                  batch = [];
                }
              }
              if (batch.length) await add(batch);
            } finally {
              await cursor.close();
            }
            const readId = randomUUID();
            const expiresAt = new Date(generatedAt.getTime() + 15 * 60_000);
            const receipt = receiptSchema.parse({
              _id: readId,
              readId,
              ...scope,
              actorUserId: c.actorUserId,
              seasonId: season.seasonId,
              seasonVersion: season.version,
              mutationFence: season.mutationFence,
              generationId: season.publishedScoring?.generationId ?? 'legacy',
              ...(season.pendingScoringOperationId
                ? { pendingOperationId: season.pendingScoringOperationId }
                : {}),
              limit: 20,
              expiresAt,
            });
            await db
              .collection<z.infer<typeof receiptSchema>>('ledgerReadCursors')
              .insertOne(receipt, { session });
            return {
              readId,
              expiresAt,
              context: {
                regionName: config.regionName,
                timezone: config.timezone,
                season: {
                  seasonId: season.seasonId,
                  selector: season.selector,
                  label: season.label,
                  startDate: season.startDate,
                  endDate: season.endDate,
                  ...(season.completionThreshold !== undefined
                    ? { completionThreshold: season.completionThreshold }
                    : {}),
                  locked: season.locked,
                  version: season.version,
                  mutationFence: season.mutationFence,
                },
                generatedAt,
                generationId: season.publishedScoring?.generationId ?? 'legacy',
                policies: season.publishedScoring
                  ? [
                      {
                        scoringPolicyId: season.publishedScoring.scoringPolicyId,
                        scoringPolicyRevision: season.publishedScoring.scoringPolicyRevision,
                      },
                    ]
                  : policies.size
                    ? [...policies.values()]
                    : [
                        {
                          scoringPolicyId:
                            season.scoring?.applied.scoringPolicyId ?? config.scoringPolicyId,
                          scoringPolicyRevision:
                            season.scoring?.applied.scoringPolicyRevision ??
                            config.scoringPolicyRevision,
                        },
                      ],
                pending: !!season.pendingScoringOperationId,
              },
              rows: metrics.rows(),
              facts,
              aos: config.aos.map(({ aoId, name, channelId, active }) => ({
                aoId,
                name,
                channelId,
                active,
              })),
              entryCount: count,
            };
          },
          { readConcern: { level: 'snapshot' }, maxCommitTimeMS: 5000 },
        );
      } finally {
        await session.endSession();
      }
    },
    async assertCurrent(c: WorkspaceContext, readId: string, forShare = false) {
      await authorize(c);
      await current.assertCurrent(c, readId, forShare);
    },
  };
}
export type LedgerReportReads = ReturnType<typeof createLedgerReportReads>;
