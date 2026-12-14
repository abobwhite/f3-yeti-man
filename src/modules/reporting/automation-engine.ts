import { createHash, randomUUID } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { z } from 'zod';
import type { LedgerReportReads } from '../entry-ledger/report-reads.ts';
import type { Season } from '../entry-ledger/season-repository.ts';
import type {
  createConfigurationProvider,
  ReadyConfiguration,
} from '../workspace-foundation/configuration.ts';
import {
  assertAutomationContext,
  type createWorkspaceContextProvider,
  type WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { HandlerResult } from '../workspace-foundation/dispatcher.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import { renderAutomation } from './automation-render.ts';
import { automationEligibility, dueOccurrence, localDate } from './automation-rules.ts';
import {
  type AutomationRun,
  automationRunSchema,
  automationSchema,
  automationScope,
  type ReportAutomation,
  validateAutomation,
} from './automation-store.ts';
import { createReportLabels, type LabelLookup } from './labels.ts';

export function createAutomationEngine(options: {
  db: Db;
  client: MongoClient;
  contexts: Pick<
    ReturnType<typeof createWorkspaceContextProvider>,
    'resolveAutomationContext' | 'fenceActive'
  >;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'assertConfigured'>;
  catalog(c: WorkspaceContext): Promise<{ config: ReadyConfiguration; seasons: Season[] }>;
  ledger: LedgerReportReads;
  operations: ReturnType<typeof createOperationRepository>;
  authorize(c: WorkspaceContext, channelId: string): Promise<unknown>;
  preparePost(
    c: WorkspaceContext,
    channelId: string,
    message: ReturnType<typeof renderAutomation>,
    run: AutomationRun,
  ): Promise<() => Promise<{ ts: string }>>;
  lookupLabels?: LabelLookup;
  now?: () => Date;
}) {
  const definitions = options.db.collection<ReportAutomation>('reportAutomations');
  const runs = options.db.collection<AutomationRun>('reportAutomationRuns');
  const labels = createReportLabels(options.db, options.lookupLabels);
  const now = options.now ?? (() => new Date());
  async function preview(
    c: WorkspaceContext,
    raw: unknown,
    timing?: { at: Date; late: boolean; runId?: string },
  ) {
    const { config, seasons } = await options.catalog(c);
    const { value } = validateAutomation(raw, config, seasons, now());
    const source = await options.ledger.read(c, (all) => {
      const season = all.find((s) => s.seasonId === value.seasonId);
      if (!season) throw new Error('REPORT_SEASON_UNKNOWN');
      return season;
    });
    if (source.context.pending) throw new Error('SCORING_UPDATE_IN_PROGRESS');
    const named = await labels(c, [...new Set(source.facts.flatMap((f) => f.userIds))]);
    const message = renderAutomation(
      value,
      source,
      new Map(named.map((p) => [p.userId, p.label])),
      timing,
    );
    await options.ledger.assertCurrent(c, source.readId, true);
    return { message, source, readId: source.readId, configurationRevision: config.revision };
  }
  function eligible(
    def: ReportAutomation,
    run: AutomationRun,
    season: { startDate: string; endDate: string },
  ) {
    const reason = automationEligibility(def, run, season, now());
    if (reason) throw new Error(reason);
  }
  async function record(
    job: Operation,
    run: AutomationRun,
    status: AutomationRun['status'],
    resultCode: string,
    extra: Partial<AutomationRun> = {},
  ) {
    const session = options.client.startSession();
    try {
      await session.withTransaction(async () => {
        await options.operations.fenceClaim(job, session);
        await runs.updateOne(
          { _id: run._id, teamId: run.teamId, regionId: run.regionId },
          {
            $set: {
              status,
              resultCode,
              ...extra,
              ...(['sent', 'failed', 'skipped', 'uncertain'].includes(status)
                ? { finishedAt: now() }
                : {}),
            },
          },
          { session },
        );
        await definitions.updateOne(
          {
            _id: run.automationId,
            teamId: run.teamId,
            regionId: run.regionId,
            version: run.version,
            lastDueAt: run.scheduledAt,
          },
          { $set: { lastStatus: `Last run: ${status}` } },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
  }
  return {
    preview,
    async tick() {
      const due = await definitions
        .find({ 'input.state': 'enabled', nextCheckAt: { $lte: now() } })
        .sort({ nextCheckAt: 1, _id: 1 })
        .limit(25)
        .toArray();
      for (const raw of due) {
        const parsed = automationSchema.safeParse(raw);
        if (!parsed.success) {
          await definitions.updateOne(
            { _id: raw._id },
            {
              $set: {
                lastStatus: 'Invalid stored schedule; admin review required.',
                nextCheckAt: new Date(now().getTime() + 60000),
              },
            },
          );
          continue;
        }
        const definition = parsed.data;
        try {
          const c = await options.contexts.resolveAutomationContext(definition.teamId);
          assertAutomationContext(c);
          if (c.regionId !== definition.regionId) throw new Error('AUTOMATION_TENANT_CHANGED');
          const { config, seasons } = await options.catalog(c);
          const { season } = validateAutomation(
            { ...definition.input, state: 'paused' },
            config,
            seasons,
            now(),
          );
          const occurrence = dueOccurrence(definition.input, season, now(), definition.notBefore);
          const session = options.client.startSession();
          try {
            await session.withTransaction(async () => {
              const changed = await definitions.updateOne(
                {
                  _id: definition._id,
                  ...automationScope(c),
                  version: definition.version,
                  'input.state': 'enabled',
                  ...(definition.lastDueAt
                    ? { lastDueAt: definition.lastDueAt }
                    : { lastDueAt: { $exists: false } }),
                  nextCheckAt: { $lte: now() },
                },
                {
                  $set: {
                    nextCheckAt: new Date(now().getTime() + 60000),
                    lastStatus:
                      localDate(now(), definition.input.timezone) > season.endDate
                        ? 'Season ended; no further posts.'
                        : definition.lastStatus?.startsWith('Blocked')
                          ? 'Scheduled'
                          : (definition.lastStatus ?? 'Scheduled'),
                    ...(occurrence &&
                    (!definition.lastDueAt || occurrence.at > definition.lastDueAt)
                      ? { lastDueAt: occurrence.at }
                      : {}),
                  },
                },
                { session },
              );
              if (
                !changed.matchedCount ||
                !occurrence ||
                (definition.lastDueAt && occurrence.at <= definition.lastDueAt)
              )
                return;
              const prior = await runs.findOne(
                { ...automationScope(c), automationId: definition._id, occurrence: occurrence.key },
                { session },
              );
              if (prior) return;
              const id = randomUUID();
              const run = automationRunSchema.parse({
                _id: id,
                ...automationScope(c),
                automationId: definition._id,
                version: definition.version,
                occurrence: occurrence.key,
                input: definition.input,
                scheduledAt: occurrence.at,
                createdAt: now(),
                late: now().getTime() - occurrence.at.getTime() >= 60000,
                status: 'queued',
                operationKey: `scheduled-report:${id}`,
              });
              await runs.insertOne(run, { session });
              await options.operations.enqueue(
                c,
                { operationKey: run.operationKey, type: 'scheduled-report', payloadRef: id },
                session,
              );
            });
          } finally {
            await session.endSession();
          }
        } catch {
          await definitions.updateOne(
            { _id: definition._id, version: definition.version },
            {
              $set: {
                lastStatus: 'Blocked: check setup, season, timezone and installation.',
                nextCheckAt: new Date(now().getTime() + 60000),
              },
            },
          );
        }
      }
      return due.length > 0;
    },
    async deliver(job: Operation): Promise<HandlerResult> {
      let initiated = false;
      let run: AutomationRun | undefined;
      const renewal = setInterval(() => {
        void options.operations.renew(job).catch(() => {});
      }, 10000);
      renewal.unref();
      try {
        const raw = await runs.findOne({
          _id: z.uuid().parse(job.payloadRef),
          teamId: job.teamId,
          regionId: job.regionId,
        });
        if (!raw) return { status: 'failed', resultCode: 'AUTOMATION_RUN_NOT_FOUND' };
        run = automationRunSchema.parse(raw);
        if (run.operationKey !== job.operationKey) throw new Error('AUTOMATION_RUN_NOT_FOUND');
        if (run.status === 'sent' || run.status === 'uncertain')
          return { status: 'uncertain', resultCode: 'AUTOMATION_ALREADY_ATTEMPTED' };
        const c = await options.contexts.resolveAutomationContext(job.teamId);
        assertAutomationContext(c);
        if (c.regionId !== job.regionId) throw new Error('AUTOMATION_TENANT_CHANGED');
        const def = automationSchema.parse(
          await definitions.findOne({ _id: run.automationId, ...automationScope(c) }),
        );
        const { seasons } = await options.catalog(c);
        const season = seasons.find((s) => s.seasonId === def.input.seasonId);
        if (!season) throw new Error('AUTOMATION_OCCURRENCE_OBSOLETE');
        eligible(def, run, season);
        const wait = await options.operations.reserveDeliverySlot(job, now(), 1100);
        if (wait)
          return { status: 'pending', resultCode: 'AUTOMATION_DELIVERY_WAIT', retryAfterMs: wait };
        await options.authorize(c, def.input.channelId);
        const built = await preview(c, def.input, {
          at: run.scheduledAt,
          late: run.late,
          runId: run._id,
        });
        const initiate = await options.preparePost(c, def.input.channelId, built.message, run);
        await options.authorize(c, def.input.channelId);
        await record(job, run, 'queued', 'AUTOMATION_PREPARED', {
          snapshot: {
            readId: built.readId,
            generationId: built.source.context.generationId,
            seasonVersion: built.source.context.season.version,
            mutationFence: built.source.context.season.mutationFence,
            generatedAt: built.source.context.generatedAt,
            renderHash: createHash('sha256').update(JSON.stringify(built.message)).digest('hex'),
          },
        });
        // Persist ambiguity before any external side effect. A crashed writer is quarantined.
        if (!(await options.operations.markSending(job))) throw new Error('REPORT_LEASE_LOST');
        const session = options.client.startSession();
        let response: Promise<{ ts: string }>;
        try {
          session.startTransaction(); // Never retry a transaction containing a Slack request.
          await options.contexts.fenceActive(c, session);
          await options.configuration.assertConfigured(c, built.configurationRevision, session);
          await options.ledger.fenceRead(c, built.readId, session);
          const fence = await definitions.updateOne(
            {
              _id: def._id,
              ...automationScope(c),
              version: run.version,
              'input.state': 'enabled',
              lastDueAt: run.scheduledAt,
            },
            { $set: { lastStatus: 'Sending' } },
            { session },
          );
          if (!fence.matchedCount) throw new Error('AUTOMATION_CHANGED');
          await options.operations.fenceSending(job, session);
          eligible(def, run, built.source.context.season);
          initiated = true;
          response = initiate();
          // Consume rejections while committing, without permitting a second external call.
          void response.catch(() => {});
          await session.commitTransaction();
        } catch (error) {
          if (session.inTransaction()) await session.abortTransaction();
          throw error;
        } finally {
          await session.endSession();
        }
        const sent = await response;
        await record(job, run, 'sent', 'AUTOMATION_SENT', {
          messageTs: sent.ts,
        });
        return { status: 'succeeded', resultCode: 'AUTOMATION_SENT', resultRef: sent.ts };
      } catch (error) {
        const code = error instanceof Error ? error.message : 'AUTOMATION_UNAVAILABLE';
        if (code === 'AUTOMATION_NOT_DUE') {
          if (run) await record(job, run, 'deferred', code);
          return {
            status: 'pending',
            resultCode: code,
            retryAfterMs: Math.min(
              300000,
              Math.max(1000, (run?.scheduledAt.getTime() ?? now().getTime()) - now().getTime()),
            ),
          };
        }
        const retryAfter =
          typeof error === 'object' && error !== null && 'retryAfter' in error
            ? Number(error.retryAfter)
            : 0;
        if (retryAfter > 0 && Number.isFinite(retryAfter)) {
          const ms = Math.min(300000, Math.ceil(retryAfter * 1000));
          await options.operations.deferDeliverySlot(job, new Date(now().getTime() + ms));
          if (run) await record(job, run, 'deferred', 'SLACK_RATE_LIMITED');
          return { status: 'pending', resultCode: 'SLACK_RATE_LIMITED', retryAfterMs: ms };
        }
        if (
          !initiated &&
          (/SCORING_UPDATE|READ_REFRESH|WriteConflict|TransientTransaction|CONFIGURATION_REVISION/.test(
            code,
          ) ||
            (typeof error === 'object' && error !== null && 'code' in error && error.code === 112))
        ) {
          if (run) await record(job, run, 'deferred', 'AUTOMATION_REFRESH_PENDING');
          return {
            status: 'pending',
            resultCode: 'AUTOMATION_REFRESH_PENDING',
            retryAfterMs: 30000,
          };
        }
        const resultCode = initiated
          ? 'AUTOMATION_POST_UNKNOWN'
          : /^AUTOMATION_(PAUSED|CHANGED|SUPERSEDED|SEASON_NOT_STARTED|SEASON_ENDED|OUTSIDE_REVISED_SEASON)$/.test(
                code,
              )
            ? code
            : 'AUTOMATION_BLOCKED_OR_OBSOLETE';
        const obsolete =
          /^AUTOMATION_(?:PAUSED|CHANGED|SUPERSEDED|SEASON_NOT_STARTED|SEASON_ENDED|OUTSIDE_REVISED_SEASON|OCCURRENCE_OBSOLETE)$/.test(
            code,
          );
        if (run)
          await record(
            job,
            run,
            initiated ? 'uncertain' : obsolete ? 'skipped' : 'failed',
            resultCode,
          );
        return initiated
          ? { status: 'uncertain', resultCode: 'AUTOMATION_POST_UNKNOWN' }
          : { status: 'failed', resultCode };
      } finally {
        clearInterval(renewal);
      }
    },
    async sharedRun(c: WorkspaceContext, id: string, channelId: string, ts: string) {
      const raw = await runs.findOne({ _id: z.uuid().parse(id), ...automationScope(c) });
      if (!raw) throw new Error('AUTOMATION_RUN_NOT_FOUND');
      const run = automationRunSchema.parse(raw);
      const outcome = await options.operations.getOutcome(c, run.operationKey);
      if (
        run.input.channelId !== channelId ||
        outcome?.status !== 'succeeded' ||
        outcome.resultRef !== ts
      )
        throw new Error('AUTOMATION_RUN_NOT_FOUND');
      return run;
    },
  };
}
export type AutomationEngine = ReturnType<typeof createAutomationEngine>;
