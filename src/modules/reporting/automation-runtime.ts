import type { App, BlockAction, ViewSubmitAction } from '@slack/bolt';
import type { ModalView } from '@slack/types';
import type { MongoClient } from 'mongodb';
import { z } from 'zod';
import { displayRegionalTimestamp } from '../../shared/date-format.ts';
import { modalErrorBlock, plainText } from '../../shared/slack-blocks.ts';
import { slackCommand } from '../../shared/slack-command.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { createOperationRepository, Operation } from '../workspace-foundation/operations.ts';
import type { AutomationDraft, createAutomationDrafts } from './automation-drafts.ts';
import type { AutomationEngine } from './automation-engine.ts';
import {
  automationInputSchema,
  automationSectionSchema,
  localDate,
  nextOccurrence,
} from './automation-rules.ts';
import {
  type AutomationSaveOutcome,
  acknowledgeAutomationSave,
} from './automation-save-controller.ts';
import type { AutomationStore } from './automation-store.ts';
import {
  automationEditorView,
  automationListView,
  automationManageView,
  automationOption,
  automationPreviewView,
  automationRunDescription,
  automationRunStatus,
  automationSectionView,
  automationStatusView,
} from './automation-views.ts';
import { renderCompetitionReport } from './report-view.ts';
import type { CompetitionReports } from './reports.ts';

const metaSchema = z.object({
  id: z.uuid(),
  version: z.number().int().positive(),
  index: z.number().int().min(0).max(3).optional(),
  rootViewId: z.string().optional(),
});
const valuesSchema = z.record(
  z.string(),
  z.record(
    z.string(),
    z.object({
      value: z.string().nullable().optional(),
      selected_option: z.object({ value: z.string() }).nullable().optional(),
      selected_options: z.array(z.object({ value: z.string() })).optional(),
      selected_conversation: z.string().nullable().optional(),
    }),
  ),
);
export function collectAutomationSettings(
  input: AutomationDraft['input'],
  raw: unknown,
  timezone: string,
) {
  const values = valuesSchema.parse(raw ?? {});
  const result = { ...input, timezone };
  if (values.name) result.name = values.name.value?.value ?? '';
  if (values.season) result.seasonId = values.season.yeti_automation_season?.selected_option?.value;
  if (values.channel) result.channelId = values.channel.value?.selected_conversation ?? undefined;
  if (values.frequency)
    result.frequency = z
      .enum(['daily', 'weekly'])
      .parse(
        (values.frequency.yeti_automation_frequency ?? values.frequency.value)?.selected_option
          ?.value,
      );
  if (values.weekday) {
    const day = values.weekday.value?.selected_option?.value;
    if (day !== undefined) result.weekday = Number(day);
    else delete result.weekday;
  }
  if (values.time) result.localTime = values.time.value?.value ?? '';
  if (values.state)
    result.state = z.enum(['paused', 'enabled']).parse(values.state.value?.selected_option?.value);
  return JSON.parse(JSON.stringify(result)) as AutomationDraft['input'];
}
export function automationError(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (error instanceof z.ZodError)
    return 'Complete the required fields. Use HH:mm (24-hour time), choose a day for weekly reports, and select supported section details and AO scope.';
  if (/VERSION|DRAFT_EXPIRED/.test(code))
    return 'This editor expired or the report changed. Reopen Manage reports to review current settings.';
  if (/SEASON_ENDED/.test(code))
    return 'That season has ended. Choose a current or future season before enabling a report.';
  if (/SEASON_OR_TIMEZONE|SEASON_UNKNOWN/.test(code))
    return 'Choose a configured season and review the workspace timezone.';
  if (/AO_UNKNOWN/.test(code))
    return 'Choose a local AO. AO Leaders requires an AO; AO standings uses the whole region.';
  if (/SCORING_UPDATE|READ_REFRESH/.test(code))
    return 'Scoring is changing. Wait for it to finish, then try again.';
  if (/TOO_LARGE|LIST_FULL/.test(code))
    return 'This complete report or list exceeds Slack’s capacity. Reduce its sections or row limits, or archive unused schedules.';
  if (/FORBIDDEN|eligible local|active installation/.test(code))
    return 'Current local Yeti Man admin access is required.';
  return 'The report was not saved. Check setup and the destination channel, invite Yeti Man if needed, then try again.';
}
export function registerAutomationRuntime(options: {
  app: App;
  client: MongoClient;
  store: AutomationStore;
  drafts: ReturnType<typeof createAutomationDrafts>;
  engine: AutomationEngine;
  operations: ReturnType<typeof createOperationRepository>;
  reports: CompetitionReports;
  resolve(teamId: string, actorUserId: string): Promise<WorkspaceContext>;
  requireAdmin(c: WorkspaceContext): Promise<void>;
  updateView(c: WorkspaceContext, viewId: string, view: ModalView): Promise<void>;
  authorizeViewer(c: WorkspaceContext, channelId: string): Promise<unknown>;
  publish(
    c: WorkspaceContext,
    message: string,
    action: { id: string; startedAt: Date },
  ): Promise<void>;
}) {
  const { app, store, drafts } = options;
  async function context(team: string, actor: string) {
    const c = await options.resolve(team, actor);
    await options.requireAdmin(c);
    return c;
  }
  async function list(c: WorkspaceContext, showArchived = false) {
    const rows = await store.list(c, showArchived);
    const latest = await store.latestRuns(c);
    const outcomes = new Map(
      (
        await options.operations.getOutcomes(
          c,
          latest.map((r) => r.operationKey),
        )
      ).map((o) => [o.operationKey, o]),
    );
    return automationListView(
      rows.map((r) => {
        const run = latest.find((item) => item.automationId === r._id);
        const outcome = run && outcomes.get(run.operationKey);
        return outcome && run
          ? {
              ...r,
              lastStatus: `${r.lastStatus?.startsWith('Blocked') ? `${r.lastStatus}\n` : ''}Last run: ${automationRunStatus(run, outcome.status)} · ${displayRegionalTimestamp(run.scheduledAt, run.input.timezone)}\n${automationRunDescription(outcome.resultCode ?? run.resultCode)}`,
            }
          : r;
      }),
      (await store.catalog(c)).seasons,
      new Date(),
      showArchived,
    );
  }
  async function manage(c: WorkspaceContext, id: string, showArchived = false) {
    const row = await store.get(c, id);
    const runs = await store.history(c, id);
    const outcomes = new Map(
      (
        await options.operations.getOutcomes(
          c,
          runs.map((r) => r.operationKey),
        )
      ).map((o) => [o.operationKey, o]),
    );
    const history = [];
    for (const run of runs) {
      const outcome = outcomes.get(run.operationKey);
      history.push({
        run,
        status: automationRunStatus(run, outcome?.status),
        code: automationRunDescription(outcome?.resultCode ?? run.resultCode),
        ts: outcome?.status === 'succeeded' ? outcome.resultRef : undefined,
      });
    }
    return automationManageView(row, history, showArchived);
  }
  app.action<BlockAction>(
    /^yeti_automation_(?:open|filter|new|manage|edit|duplicate|resume|unarchive|pause|archive|section|add|up|down|remove|preview|back|type|frequency)$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id || !body.trigger_id) return;
      const action = body.actions[0];
      if (!action) return;
      const name = action.action_id.replace('yeti_automation_', '');
      let viewId = body.view?.id;
      const rootViewId = viewId;
      const value = 'value' in action ? action.value : undefined;
      if (name === 'open')
        viewId = (
          await client.views.open({
            trigger_id: body.trigger_id,
            view: automationStatusView('Loading scheduled reports…'),
          })
        ).view?.id;
      else if (['new', 'edit', 'duplicate', 'section', 'preview'].includes(name))
        viewId = (
          await client.views.push({
            trigger_id: body.trigger_id,
            view: { ...automationStatusView('Loading report…'), close: plainText('Back') },
          })
        ).view?.id;
      if (!viewId) return;
      let c: WorkspaceContext | undefined;
      let draft: AutomationDraft | undefined;
      try {
        c = await context(body.team.id, body.user.id);
        const showArchived = z
          .object({ showArchived: z.boolean().default(false) })
          .parse(JSON.parse(body.view?.private_metadata || '{}')).showArchived;
        if (name === 'filter') {
          await client.views.update({
            view_id: viewId,
            view: await list(c, z.enum(['true', 'false']).parse(value) === 'true'),
          });
          return;
        }
        if (name === 'manage') {
          await client.views.update({
            view_id: viewId,
            view: await manage(c, z.uuid().parse(value), showArchived),
          });
          return;
        }
        if (['pause', 'archive', 'resume', 'unarchive'].includes(name)) {
          const [id, version] = (value ?? '').split(':');
          const reportId = z.uuid().parse(id);
          const expectedVersion = z.coerce.number().int().positive().parse(version);
          if (name === 'resume' || name === 'unarchive')
            await store.reactivate(c, reportId, expectedVersion, name);
          else
            await store.stop(
              c,
              reportId,
              expectedVersion,
              name === 'pause' ? 'paused' : 'archived',
            );
          await client.views.update({
            view_id: viewId,
            view:
              name === 'archive'
                ? await list(c, showArchived)
                : await manage(c, reportId, showArchived),
          });
          await options.publish(
            c,
            name === 'unarchive'
              ? 'Scheduled report unarchived and paused. Resume when ready.'
              : `Scheduled report ${name === 'resume' ? 'enabled' : name === 'pause' ? 'paused' : 'archived'}.`,
            { id: crypto.randomUUID(), startedAt: new Date() },
          );
          return;
        }
        const catalog = await store.catalog(c);
        let view: ModalView;
        if (name === 'open') view = await list(c);
        else if (['new', 'edit', 'duplicate'].includes(name)) {
          const old = name === 'new' ? undefined : await store.get(c, z.uuid().parse(value));
          const today = localDate(new Date(), catalog.config.timezone);
          const currentSeason = catalog.seasons.find(
            (s) => s.startDate <= today && s.endDate >= today,
          );
          draft = await drafts.create(
            c,
            old
              ? {
                  ...old.input,
                  timezone: catalog.config.timezone,
                  ...(name === 'duplicate'
                    ? {
                        name: `${old.input.name} copy`.slice(0, 80),
                        state: 'paused',
                        seasonId: undefined,
                      }
                    : {}),
                }
              : {
                  name: '',
                  ...(currentSeason ? { seasonId: currentSeason.seasonId } : {}),
                  timezone: catalog.config.timezone,
                  sections: [{ type: 'leaderboard', details: [], rowLimit: 20 }],
                  frequency: 'weekly',
                  weekday: 1,
                  localTime: '08:00',
                  state: 'paused',
                },
            name === 'edit' ? old?._id : undefined,
            name === 'edit' ? old?.version : undefined,
            viewId,
            rootViewId,
          );
          view = automationEditorView(draft, catalog);
        } else {
          const meta = metaSchema.parse(JSON.parse(body.view?.private_metadata ?? ''));
          draft = await drafts.get(c, meta.id, meta.version);
          if (name === 'type' ? meta.rootViewId !== draft.viewId : rootViewId !== draft.viewId)
            throw new Error('AUTOMATION_DRAFT_EXPIRED');
          if (name === 'type') {
            const selected =
              'selected_option' in action ? action.selected_option?.value : undefined;
            const type = z.enum(['leaderboard', 'cold', 'aos', 'ao']).parse(selected);
            if (meta.index === undefined || !meta.rootViewId)
              throw new Error('AUTOMATION_DRAFT_EXPIRED');
            const raw = valuesSchema.parse(body.view?.state?.values ?? {});
            const aoId = Object.entries(raw).find(([key]) => key.startsWith('ao_'))?.[1]
              .yeti_automation_scope?.selected_option?.value;
            view = automationSectionView(draft, meta.index, meta.rootViewId, catalog.config, {
              type,
              details: [],
              rowLimit: Number(raw.rows?.value?.value ?? 20),
              ...(aoId && aoId !== 'region' && type !== 'aos' ? { aoId } : {}),
            });
          } else {
            const input = collectAutomationSettings(
              draft.input,
              body.view?.state?.values,
              catalog.config.timezone,
            );
            const sections = [...(input.sections ?? [])];
            const index = Number(value);
            if (
              ['section', 'up', 'down', 'remove'].includes(name) &&
              (!Number.isInteger(index) || index < 0 || index >= sections.length)
            )
              throw new Error('AUTOMATION_DRAFT_EXPIRED');
            if (name === 'add' && sections.length < 4)
              sections.push({ type: 'cold', details: [], rowLimit: 20 });
            if (name === 'remove' && sections.length > 1) sections.splice(index, 1);
            if (name === 'up' && index > 0)
              [sections[index - 1], sections[index]] = [sections[index], sections[index - 1]];
            if (name === 'down' && index + 1 < sections.length)
              [sections[index + 1], sections[index]] = [sections[index], sections[index + 1]];
            draft = await drafts.put(c, draft, {
              input: { ...input, sections },
              reviewed: false,
              ...(name === 'preview' ? { previewViewId: viewId } : {}),
            });
            if (name === 'section') {
              if (!rootViewId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
              // Update the retained parent metadata before pushing edits into its third stack slot.
              await client.views.update({
                view_id: rootViewId,
                view: automationEditorView(draft, catalog),
              });
              view = automationSectionView(draft, index, rootViewId, catalog.config);
            } else if (name === 'preview') {
              if (!rootViewId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
              await client.views.update({
                view_id: rootViewId,
                view: automationEditorView(draft, catalog),
              });
              automationInputSchema.parse(draft.input);
              await options.operations.enqueue(c, {
                operationKey: `automation-preview:${draft._id}:${draft.version}`,
                type: 'automation-preview',
                payloadRef: JSON.stringify({ id: draft._id, version: draft.version }),
              });
              return;
            } else view = automationEditorView(draft, catalog);
          }
        }
        await client.views.update({ view_id: viewId, view });
      } catch (error) {
        let view: ModalView = {
          ...automationStatusView(automationError(error), 'error'),
          close: plainText('Back'),
        };
        if (c && ['pause', 'archive', 'resume', 'unarchive'].includes(name)) {
          try {
            view = await manage(
              c,
              z.uuid().parse(value?.split(':')[0]),
              z
                .object({ showArchived: z.boolean().default(false) })
                .parse(JSON.parse(body.view?.private_metadata || '{}')).showArchived,
            );
            view.blocks.unshift(modalErrorBlock(automationError(error)));
          } catch {
            /* No current authorized report remains to manage. */
          }
        }
        if (c && draft && name !== 'section' && name !== 'type' && name !== 'preview') {
          try {
            view = automationEditorView(
              await drafts.get(c, draft._id),
              await store.catalog(c),
              automationError(error),
            );
          } catch {
            /* No editable state remains. */
          }
        }
        await client.views.update({ view_id: viewId, view });
      }
    },
  );
  app.options(/^yeti_automation_(?:season|scope)$/, async ({ ack, body, options: query }) => {
    try {
      const c = await context(body.team?.id ?? '', body.user.id);
      const meta = metaSchema.parse(JSON.parse(body.view?.private_metadata ?? ''));
      await drafts.get(c, meta.id, meta.version);
      const { config, seasons } = await store.catalog(c);
      const choices =
        body.action_id === 'yeti_automation_season'
          ? seasons.map((s) => automationOption(s.label, s.seasonId))
          : [
              automationOption('Region', 'region'),
              ...config.aos.map((a) =>
                automationOption(`${a.name}${a.active ? '' : ' (inactive)'}`, a.aoId),
              ),
            ];
      await ack({
        options: choices
          .filter((x) => x.text.text.toLowerCase().includes(query.value.toLowerCase()))
          .slice(0, 100),
      });
    } catch {
      await ack({ options: [] });
    }
  });
  app.view('yeti_automation_section_save', async ({ ack, body, view, client }) => {
    try {
      const c = await context(body.team?.id ?? '', body.user.id);
      const meta = metaSchema.parse(JSON.parse(view.private_metadata));
      if (meta.index === undefined || !meta.rootViewId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      const draft = await drafts.get(c, meta.id, meta.version);
      if (meta.rootViewId !== draft.viewId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      const v = valuesSchema.parse(view.state.values);
      const type = z
        .enum(['leaderboard', 'cold', 'aos', 'ao'])
        .parse(v.report?.yeti_automation_type?.selected_option?.value);
      const aoId = v[`ao_${type}`]?.yeti_automation_scope?.selected_option?.value;
      const section = automationSectionSchema.parse({
        type,
        ...(aoId && aoId !== 'region' ? { aoId } : {}),
        rowLimit: Number(v.rows?.value?.value),
        details: v[`details_${type}`]?.value?.selected_options?.map((o) => o.value) ?? [],
      });
      const catalog = await store.catalog(c);
      if (section.aoId && !catalog.config.aos.some((a) => a.aoId === section.aoId))
        throw new Error('REPORT_AO_UNKNOWN');
      const sections = [...(draft.input.sections ?? [])];
      sections[meta.index] = section;
      const after = await drafts.put(c, draft, {
        input: { ...draft.input, sections },
        reviewed: false,
      });
      await client.views.update({
        view_id: meta.rootViewId,
        view: automationEditorView(after, catalog),
      });
      await ack();
    } catch (error) {
      await ack({ response_action: 'errors', errors: { report: automationError(error) } });
    }
  });
  app.view<ViewSubmitAction>('yeti_automation_save', async ({ ack, body, view }) => {
    const startedAt = new Date();
    let actionId: string = crypto.randomUUID();
    let c: WorkspaceContext | undefined;
    let draft: AutomationDraft | undefined;
    const work = (async (): Promise<AutomationSaveOutcome> => {
      try {
        c = await context(body.team?.id ?? '', body.user.id);
        const meta = metaSchema.parse(JSON.parse(view.private_metadata));
        draft = await drafts.get(c, meta.id, meta.version);
        if (view.id !== draft.viewId && view.id !== draft.previewViewId)
          throw new Error('AUTOMATION_DRAFT_EXPIRED');
        const catalog = await store.catalog(c);
        const input = collectAutomationSettings(
          draft.input,
          view.state.values,
          catalog.config.timezone,
        );
        // Retain the submitted proposal even when validation fails; preview is optional.
        draft = await drafts.put(c, draft, { input, reviewed: false });
        automationInputSchema.parse(input);
        actionId = `automation-save:${draft._id}:${draft.version}`;
        const before = draft;
        const actor = c;
        const session = options.client.startSession();
        try {
          draft = await session.withTransaction(async () => {
            await options.operations.enqueue(
              actor,
              {
                operationKey: actionId,
                type: 'automation-save',
                payloadRef: before._id,
              },
              session,
            );
            return drafts.put(
              actor,
              before,
              {
                status: 'queued',
                saveOperationKey: actionId,
                submittedAt: startedAt,
              },
              session,
            );
          });
        } finally {
          await session.endSession();
        }
        const until = Date.now() + 180000;
        while (Date.now() < until) {
          const outcome = await options.operations.getOutcome(c, actionId);
          const current = await drafts.result(c, draft._id, actionId);
          if (current.status === 'complete') return { async notify() {} };
          if (current.status === 'editing' && current.lastError) {
            draft = current;
            throw new Error(current.lastError ?? 'AUTOMATION_NOT_SAVED');
          }
          if (outcome && ['failed', 'uncertain'].includes(outcome.status)) break;
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        const message =
          'The save result could not be confirmed. Reopen Manage reports to check the current settings. Home will show any confirmed outcome.';
        return {
          view: automationStatusView(message, 'error'),
          notify: () => options.publish(actor, message, { id: actionId, startedAt }),
        };
      } catch (error) {
        const message = draft?.lastError ?? automationError(error);
        let errorView: ModalView = automationStatusView(message, 'error');
        if (c && draft) {
          try {
            draft = await drafts.get(c, draft._id);
            const catalog = await store.catalog(c);
            errorView = automationEditorView(draft, catalog, message);
            if (view.id === draft.previewViewId && draft.viewId) {
              await options.updateView(c, draft.viewId, errorView);
              const start = view.blocks.findIndex((b) => b.type === 'divider');
              const end = view.blocks.reduce((last, b, i) => (b.type === 'divider' ? i : last), -1);
              if (start < 0 || end <= start) throw new Error('AUTOMATION_DRAFT_EXPIRED');
              errorView = automationPreviewView(
                draft,
                { blocks: view.blocks.slice(start + 1, end) },
                'Use Back to change settings, or retry saving.',
                message,
              );
            }
          } catch {
            /* Expired or no longer editable; offer a safe terminal error. */
          }
        }
        const actor = c;
        return {
          view: errorView,
          notify: actor
            ? () =>
                options.publish(actor, `Scheduled report not saved. ${message}`, {
                  id: actionId,
                  startedAt,
                })
            : async () => {
                const resolved = await options.resolve(body.team?.id ?? '', body.user.id);
                await options.publish(resolved, `Scheduled report not saved. ${message}`, {
                  id: actionId,
                  startedAt,
                });
              },
        };
      }
    })();
    await acknowledgeAutomationSave(work, ack, () =>
      app.logger.info('Scheduled report outcome retained for Home recovery.'),
    );
  });
  app.view(
    { callback_id: /^yeti_automation_(?:list|manage_view)$/, type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        await drafts.discardModal(
          await options.resolve(body.team?.id ?? '', body.user.id),
          view.id,
        );
      } catch {
        /* Expired installation; editing state expires by TTL. */
      }
    },
  );
  app.view(
    { callback_id: 'yeti_automation_save', type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        const c = await context(body.team?.id ?? '', body.user.id);
        await drafts.discard(c, metaSchema.parse(JSON.parse(view.private_metadata)).id);
      } catch {
        /* Expired or unauthorized. */
      }
    },
  );
  app.view('yeti_automation_manage_view', async ({ ack, body, view }) => {
    try {
      await ack({
        response_action: 'update',
        view: await list(
          await context(body.team?.id ?? '', body.user.id),
          z
            .object({ showArchived: z.boolean().default(false) })
            .parse(JSON.parse(view.private_metadata || '{}')).showArchived,
        ),
      });
    } catch (error) {
      await ack({
        response_action: 'update',
        view: automationStatusView(automationError(error), 'error'),
      });
    }
  });
  app.action('yeti_automation_expand', async ({ ack, body, respond }) => {
    await ack();
    try {
      const b = z
        .object({
          team: z.object({ id: z.string() }),
          user: z.object({ id: z.string() }),
          container: z.object({
            type: z.literal('message'),
            channel_id: z.string(),
            message_ts: z.string().regex(/^\d+\.\d+$/),
          }),
          actions: z.array(z.object({ value: z.string() })).length(1),
        })
        .parse(body);
      const c = await options.resolve(b.team.id, b.user.id);
      const target = z
        .object({ runId: z.uuid(), index: z.number().int().min(0).max(3) })
        .parse(JSON.parse(b.actions[0].value));
      await options.authorizeViewer(c, b.container.channel_id);
      const run = await options.engine.sharedRun(
        c,
        target.runId,
        b.container.channel_id,
        b.container.message_ts,
      );
      const section = run.input.sections[target.index];
      if (!section) throw new Error('AUTOMATION_RUN_NOT_FOUND');
      const season = (await store.catalog(c)).seasons.find(
        (s) => s.seasonId === run.input.seasonId,
      );
      if (!season) throw new Error('REPORT_SEASON_UNKNOWN');
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        ...renderCompetitionReport(
          await options.reports.create(
            c,
            {
              type: section.type,
              selector: season.selector,
              ...(section.aoId ? { aoSelector: section.aoId } : {}),
            },
            undefined,
            true,
          ),
        ),
      });
    } catch {
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: `These results are unavailable. Run ${slackCommand()} leaderboard to view current results privately.`,
      });
    }
  });
  const save = async (job: Operation) => {
    const renewal = setInterval(() => {
      void options.operations.renew(job).catch(() => {});
    }, 10000);
    renewal.unref();
    async function updateDraft(
      actor: WorkspaceContext,
      before: AutomationDraft,
      patch: Parameters<typeof drafts.put>[2],
    ) {
      const session = options.client.startSession();
      try {
        return await session.withTransaction(async () => {
          await options.operations.fenceClaim(job, session);
          return drafts.put(actor, before, patch, session);
        });
      } finally {
        await session.endSession();
      }
    }
    let c: WorkspaceContext | undefined;
    let draft: AutomationDraft | undefined;
    let saved = false;
    try {
      draft = await drafts.queued(job);
      if (job.operationKey !== (draft.saveOperationKey ?? `automation-save:${draft._id}`))
        throw new Error('AUTOMATION_DRAFT_EXPIRED');
      c = await context(job.teamId, draft.actorUserId);
      if (c.regionId !== job.regionId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      if (draft.status !== 'complete') {
        await store.save(
          c,
          draft.automationId,
          draft.input,
          draft.expectedVersion,
          job.operationKey,
        );
        saved = true;
        await updateDraft(c, draft, { status: 'complete' });
      } else saved = true;
      await options.publish(c, 'Scheduled report saved.', {
        id: job.operationKey,
        startedAt: draft.submittedAt ?? draft.createdAt,
      });
      return {
        status: 'succeeded' as const,
        resultCode: 'AUTOMATION_SAVED',
        resultRef: draft.automationId,
      };
    } catch (error) {
      if (
        saved ||
        (error instanceof Error && /Mongo|Network|Timeout/i.test(`${error.name} ${error.message}`))
      )
        return {
          status: 'pending' as const,
          resultCode: 'AUTOMATION_SAVE_RETRY',
          retryAfterMs: 1000,
        };
      if (c && draft) {
        if (draft.status === 'queued') {
          try {
            await updateDraft(c, draft, {
              status: 'editing',
              reviewed: false,
              lastError: automationError(error),
            });
          } catch {
            // An expired worker cannot reopen an active submission or publish a false failure.
            return { status: 'failed' as const, resultCode: 'AUTOMATION_SAVE_SUPERSEDED' };
          }
        }
        await options.publish(c, `Scheduled report not saved. ${automationError(error)}`, {
          id: job.operationKey,
          startedAt: draft.submittedAt ?? draft.createdAt,
        });
      }
      return { status: 'failed' as const, resultCode: 'AUTOMATION_NOT_SAVED' };
    } finally {
      clearInterval(renewal);
    }
  };
  const preview = async (job: Operation) => {
    let c: WorkspaceContext | undefined;
    let draft: AutomationDraft | undefined;
    const renew = setInterval(() => {
      void options.operations.renew(job).catch(() => {});
    }, 10000);
    renew.unref();
    try {
      draft = await drafts.preview(job);
      if (job.operationKey !== `automation-preview:${draft._id}:${draft.version}`)
        throw new Error('AUTOMATION_DRAFT_EXPIRED');
      c = await options.resolve(job.teamId, draft.actorUserId);
      if (c.regionId !== job.regionId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      await options.requireAdmin(c);
      if (!draft.viewId || !draft.previewViewId) throw new Error('AUTOMATION_DRAFT_EXPIRED');
      const editorId = draft.viewId;
      const previewId = draft.previewViewId;
      const input = automationInputSchema.parse(draft.input);
      await options.authorizeViewer(c, input.channelId);
      const built = await options.engine.preview(c, input);
      const session = options.client.startSession();
      const before = draft;
      const actor = c;
      try {
        draft = await session.withTransaction(async () => {
          await options.operations.fenceClaim(job, session);
          return drafts.put(actor, before, { input, reviewed: true }, session);
        });
      } finally {
        await session.endSession();
      }
      const catalog = await store.catalog(c);
      await drafts.get(c, draft._id, draft.version);
      await options.updateView(c, editorId, automationEditorView(draft, catalog));
      const season = catalog.seasons.find((s) => s.seasonId === input.seasonId);
      const next =
        season && input.state === 'enabled' ? nextOccurrence(input, season, new Date()) : undefined;
      await options.updateView(
        c,
        previewId,
        automationPreviewView(
          draft,
          built.message,
          next
            ? `Next run: ${displayRegionalTimestamp(next.at, input.timezone)}`
            : input.state === 'enabled'
              ? 'No eligible run remains in this season. Change the schedule or season dates before expecting a post.'
              : 'Paused: no posts until explicitly enabled.',
        ),
      );
      return { status: 'succeeded' as const, resultCode: 'AUTOMATION_PREVIEW_READY' };
    } catch (error) {
      // Stale workers never overwrite a newer preview. The retained editor can be previewed again.
      if (
        c &&
        draft?.previewViewId &&
        !(
          error instanceof Error &&
          /AUTOMATION_DRAFT_EXPIRED|OPERATION_LEASE_LOST/.test(error.message)
        )
      ) {
        await options.updateView(c, draft.previewViewId, {
          ...automationStatusView(automationError(error), 'error'),
          close: plainText('Back'),
        });
      }
      return { status: 'failed' as const, resultCode: 'AUTOMATION_PREVIEW_FAILED' };
    } finally {
      clearInterval(renew);
    }
  };
  return { save, preview };
}
