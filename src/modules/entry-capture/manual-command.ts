import type { ClientSession } from 'mongodb';
import { slackCommand } from '../../shared/slack-command.ts';
import type { createEntryProvider, SaveReceipt } from '../entry-ledger/entries.ts';
import { validateWorkoutReference } from '../entry-ledger/workout-reference.ts';
import { reportHelp } from '../reporting/competition.ts';
import {
  type ChannelClient,
  requirePublicLocalDestination,
} from '../workspace-foundation/channels.ts';
import type {
  createConfigurationProvider,
  ReadyConfiguration,
} from '../workspace-foundation/configuration.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import { requireMember } from '../workspace-foundation/members.ts';
import type { createDraftRepository, EntryDraft } from './drafts.ts';
import {
  editorErrorMessage,
  editorView,
  localToday,
  privateStatusView,
  readEditorValues,
  refreshDraft,
  scheduleTimes,
  validateSubmission,
} from './editor.ts';
import { assertEditOrigin, assertModifiable, modifySeed, reviewModification } from './modify.ts';

export function assertEditingDraft(draft: EntryDraft, version: number, now: Date): void {
  if (draft.status !== 'editing' || draft.version !== version)
    throw new Error('DRAFT_VERSION_CONFLICT');
  if (draft.expiresAt <= now) throw new Error('DRAFT_EXPIRED');
}
export function manualCommandKind(text: string): 'capture' | 'configure' | 'help' {
  const command = text.trim().toLowerCase();
  return command === '' || command === 'log'
    ? 'capture'
    : command === 'configure'
      ? 'configure'
      : 'help';
}
export const captureHelp =
  'Use /yeti or /yeti log to enter a workout privately. Use /yeti edit <entry ID> to open a saved entry; run it outside an AO channel to correct the AO. Review the AO, workout date/time, whole actual temperature (-40 to 120°F), and local PAX. Only open configured seasons count; workouts cannot start in the future. The completion target is set per season. Use /yeti me to check progress. /yeti resume checks your latest save or recovers its private inputs; /yeti resume <draft ID> selects a specific proposal. /yeti nation checks your latest F3 Nation App save, including a closed or uncertain result. /yeti configure opens admin setup. ' +
  reportHelp;

export function createManualCapture(options: {
  drafts: ReturnType<typeof createDraftRepository>;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'assertConfigured'>;
  entries: Pick<
    ReturnType<typeof createEntryProvider>,
    'saveEntry' | 'getEntry' | 'getSaveReceipt' | 'getSummaryState'
  > &
    Partial<Pick<ReturnType<typeof createEntryProvider>, 'scoringConfiguration'>>;
  entryLink?(context: WorkspaceContext, entryId: string): Promise<string | undefined>;
  assertActive(context: WorkspaceContext): Promise<unknown>;
  requireAdmin?(context: WorkspaceContext): Promise<void>;
  enqueue(
    context: WorkspaceContext,
    input: { operationKey: string; type: string; payloadRef: string },
    session: ClientSession,
  ): Promise<unknown>;
  now?: () => Date;
}) {
  const now = options.now ?? (() => new Date());
  async function forDate(context: WorkspaceContext, config: ReadyConfiguration, date: string) {
    return options.entries.scoringConfiguration
      ? options.entries.scoringConfiguration(context, date, config)
      : config;
  }
  async function assertBrowserAdmin(context: WorkspaceContext, origin: string) {
    if (origin !== 'admin-browser') return;
    if (!options.requireAdmin) throw new Error('NOT_FOUND_OR_FORBIDDEN');
    await options.requireAdmin(context);
  }
  async function current(context: WorkspaceContext, id: string, version: number) {
    await options.assertActive(context);
    const draft = await options.drafts.get(context, id);
    await assertBrowserAdmin(context, draft.originChannelId);
    assertEditingDraft(draft, version, now());
    return draft;
  }
  async function recover(
    context: WorkspaceContext,
    id: string,
    version: number,
    code: string,
    raw?: unknown,
    restart = false,
    forceFresh = false,
  ) {
    // Actor scope is checked before retaining any input; stale responses never replace newer forms.
    const draft = await options.drafts.get(context, id);
    await assertBrowserAdmin(context, draft.originChannelId);
    // Explicit Check result carries no proposed edits and may recover the latest actor-owned result.
    if (restart && raw === undefined) version = draft.version;
    if (draft.version !== version && draft.status === 'editing')
      return privateStatusView(
        'This form is no longer current. Your newer private draft is retained. Close this view and reopen the entry.',
        'error',
      );
    if (draft.status === 'queued') {
      await options.assertActive(context);
      return privateStatusView(
        'Save is still processing. Your complete input is retained privately; no successful save is confirmed yet. Check again after processing completes.',
        undefined,
        draft,
      );
    }
    if (draft.status === 'saved' && draft.receiptEntryId) {
      await options.assertActive(context);
      const link = await options.entryLink?.(context, draft.receiptEntryId);
      return privateStatusView(
        `Your entry is committed.${link ? ` <${link}|View entry>` : ' Its Slack summary may still be pending; delivery retries automatically.'}`,
      );
    }
    if (draft.version !== version || draft.status !== 'editing')
      return privateStatusView(
        'This form is no longer current. Another Save may be processing or completed. Your current draft is retained; reopen the entry after checking its summary.',
        'error',
      );
    if (!forceFresh && draft.resultViewStarted && !draft.resultViewHash) {
      await options.assertActive(context);
      return privateStatusView(
        `The previous private result delivery is uncertain. Your complete proposed input is retained. Close this window and run ${slackCommand()} resume ${draft._id} to open a fresh private form safely.`,
        'error',
        draft,
      );
    }
    const values = raw === undefined ? draft.values : readEditorValues(raw, draft);
    const retained = {
      ...draft,
      values,
      errorCode: draft.errorCode === 'DRAFT_REVIEW_REQUIRED' ? draft.errorCode : code,
      version: draft.version + 1,
    };
    await options.drafts.replace(context, draft, retained, undefined, true);
    try {
      await options.assertActive(context);
      const config = await forDate(
        context,
        await options.configuration.assertConfigured(context),
        values.localDate,
      );
      if (draft.expiresAt <= now() || forceFresh) {
        if (!restart)
          return privateStatusView(
            `${editorErrorMessage('DRAFT_EXPIRED', draft.entryId)} Your inputs are retained. Back / Edit inputs opens a fresh form for review.`,
            'error',
            retained,
          );
        const {
          _id,
          teamId: _team,
          regionId: _region,
          actorUserId: _actor,
          version: _version,
          status: _status,
          resultViewStarted: _rendered,
          resultViewHash: _hash,
          operationKey: _operation,
          receiptEntryId: _receipt,
          duplicate: _duplicate,
          ...seed
        } = retained;
        const fresh = await options.drafts.create(context, {
          ...seed,
          errorCode: 'DRAFT_REVIEW_REQUIRED',
          expiresAt: new Date(now().getTime() + 30 * 60_000),
          createdAt: now(),
        });
        await options.drafts.replace(context, retained, {
          ...retained,
          status: 'cancelled',
          version: retained.version + 1,
        });
        return editorView(fresh, config);
      }
      return editorView(retained, config);
    } catch {
      return privateStatusView(editorErrorMessage('SETUP_REQUIRED'), 'error', retained);
    }
  }
  return {
    recover,
    async resume(context: WorkspaceContext, id: string, slack: ChannelClient) {
      await requireMember(context, context.actorUserId, slack, options.assertActive);
      const draft = await options.drafts.get(context, id);
      await assertBrowserAdmin(context, draft.originChannelId);
      return recover(context, id, draft.version, 'DRAFT_REVIEW_REQUIRED', undefined, true, true);
    },
    async modify(
      context: WorkspaceContext,
      entryId: string,
      originChannelId: string,
      slack: ChannelClient,
    ) {
      await requireMember(context, context.actorUserId, slack, options.assertActive);
      await assertBrowserAdmin(context, originChannelId);
      const config = await options.configuration.assertConfigured(context);
      const state = await options.entries.getSummaryState(context, entryId);
      const effective = await forDate(context, config, state.entry.workoutReference.localDate);
      const seed = {
        ...modifySeed(state.entry, state.locked, effective, originChannelId, now()),
        reviewedScoring: effective.entryScoring,
      };
      if (seed.fixedAoId)
        await requirePublicLocalDestination(
          context,
          originChannelId,
          context.actorUserId,
          slack,
          options.assertActive,
        );
      const draft = await options.drafts.create(context, seed);
      return { draft, view: editorView(draft, effective) };
    },
    async open(context: WorkspaceContext, originChannelId: string, slack: ChannelClient) {
      await requireMember(context, context.actorUserId, slack, options.assertActive);
      const config = await options.configuration.assertConfigured(context);
      const mapped = config.aos.find((ao) => ao.channelId === originChannelId);
      if (mapped && !mapped.active) throw new Error('AO_NOT_ACTIVE');
      if (mapped)
        await requirePublicLocalDestination(
          context,
          mapped.channelId,
          context.actorUserId,
          slack,
          options.assertActive,
        );
      const localDate = localToday(now(), config.timezone);
      const effective = await forDate(context, config, localDate);
      const times = mapped ? scheduleTimes(config, mapped.aoId, localDate) : [];
      const draft = await options.drafts.create(context, {
        originChannelId,
        ...(mapped ? { fixedAoId: mapped.aoId } : {}),
        configurationRevision: config.revision,
        reviewedScoring: effective.entryScoring,
        values: {
          aoId: mapped?.aoId ?? '',
          localDate,
          localStartTime: times.length === 1 ? times[0] : '',
          temperatureF: '',
          paxUserIds: [],
          offset: '',
        },
        timeOrigin: times.length === 1 ? 'schedule' : 'required',
        timeGeneration: 0,
        createdAt: now(),
        expiresAt: new Date(now().getTime() + 30 * 60_000),
      });
      return { draft, view: editorView(draft, effective) };
    },
    async change(
      context: WorkspaceContext,
      id: string,
      version: number,
      raw: unknown,
      changedBlockId: string,
    ) {
      const draft = await current(context, id, version);
      const config = await options.configuration.assertConfigured(
        context,
        draft.configurationRevision,
      );
      const values = readEditorValues(raw, draft);
      const effective = await forDate(context, config, values.localDate);
      const updated = {
        ...refreshDraft(draft, values, changedBlockId, config, now()),
        reviewedScoring: effective.entryScoring,
      };
      const view = editorView(updated, effective);
      await options.drafts.replace(context, draft, updated);
      return view;
    },
    async review(context: WorkspaceContext, id: string, version: number, raw: unknown) {
      const draft = await current(context, id, version);
      let config = await options.configuration.assertConfigured(context);
      const { errorCode: _previousError, ...retained } = draft;
      const values = readEditorValues(raw, draft);
      config = await forDate(context, config, values.localDate);
      if (config.scoringUpdate) {
        const pending: EntryDraft = {
          ...draft,
          values,
          errorCode: 'SCORING_UPDATE_IN_PROGRESS',
          version: draft.version + 1,
          expiresAt: new Date(now().getTime() + 30 * 60_000),
        };
        await options.drafts.replace(context, draft, pending);
        return editorView(pending, config);
      }
      const effective = config;
      let reviewed = { ...retained, values, configurationRevision: config.revision };
      if (draft.entryId) {
        const state = await options.entries.getSummaryState(context, draft.entryId);
        assertModifiable(state.entry, state.locked);
        reviewed = reviewModification(draft, values, state.entry, config);
      }
      const updated = {
        ...reviewed,
        reviewedScoring: effective.entryScoring,
        version: draft.version + 1,
        expiresAt: new Date(now().getTime() + 30 * 60_000),
      };
      const view = editorView(updated, effective);
      await options.drafts.replace(context, draft, updated);
      return view;
    },
    async submit(
      context: WorkspaceContext,
      id: string,
      version: number,
      raw: unknown,
      viewId: string,
      resultDelivery: EntryDraft['resultDelivery'] = 'modal',
    ) {
      const draft = await current(context, id, version);
      const config = await options.configuration.assertConfigured(context);
      if (draft.errorCode === 'DRAFT_REVIEW_REQUIRED') throw new Error('DRAFT_REVIEW_REQUIRED');
      if (draft.reviewTarget) throw new Error('REVIEW_CURRENT_ENTRY');
      const values = readEditorValues(raw, draft);
      assertEditOrigin(draft, config);
      // A stale configuration must reach the private review path even if it invalidates the proposed AO.
      if (config.revision === draft.configurationRevision) {
        validateSubmission(values, draft, config);
        // Pure reference checks run before the modal is replaced by the save receipt.
        // The ledger repeats these checks with authoritative membership and commit fences.
        validateWorkoutReference(
          {
            aoId: values.aoId,
            localDate: values.localDate,
            localStartTime: values.localStartTime,
            timezone: config.timezone,
            paxUserIds: values.paxUserIds,
            ...(values.offset ? { offset: values.offset } : {}),
          },
          new Set([values.aoId]),
          new Set(values.paxUserIds),
          now(),
        );
      }
      const operationKey = `manual:${draft._id}:${draft.version}`;
      const { resultViewHash: _previousHash, ...queueSeed } = draft;
      const queued: EntryDraft = {
        ...queueSeed,
        values,
        status: 'queued',
        viewId,
        resultDelivery,
        submittedAt: now(),
        resultViewStarted: false,
        operationKey,
        version: draft.version + 1,
      };
      await options.drafts.queue(
        context,
        draft,
        queued,
        (session) =>
          options.enqueue(
            context,
            { operationKey, type: 'manual-entry-save', payloadRef: draft._id },
            session,
          ),
        now(),
      );
      return queued;
    },
    async cancel(context: WorkspaceContext, id: string, version: number) {
      await options.assertActive(context);
      const draft = await options.drafts.get(context, id);
      await assertBrowserAdmin(context, draft.originChannelId);
      if (draft.status !== 'editing' || draft.version !== version) return;
      await options.drafts.replace(context, draft, {
        ...draft,
        status: 'cancelled',
        version: draft.version + 1,
      });
    },
    async process(
      context: WorkspaceContext,
      id: string,
      operationKey: string,
      slack: ChannelClient,
    ) {
      const draft = await options.drafts.get(context, id);
      await assertBrowserAdmin(context, draft.originChannelId);
      if (draft.operationKey !== operationKey) throw new Error('DRAFT_OPERATION_MISMATCH');
      if (
        (draft.status === 'saved' || (draft.status === 'editing' && draft.duplicate)) &&
        draft.receiptEntryId
      )
        return {
          draft,
          entry: await options.entries.getEntry(context, draft.receiptEntryId),
          duplicate: draft.duplicate ?? false,
        };
      if (draft.status !== 'queued') throw new Error('DRAFT_NOT_QUEUED');
      let receipt: SaveReceipt;
      try {
        await requireMember(context, context.actorUserId, slack, options.assertActive);
        const committed = await options.entries.getSaveReceipt(context, operationKey);
        if (committed) receipt = committed;
        else {
          const config = await options.configuration.assertConfigured(
            context,
            draft.configurationRevision,
          );
          if (
            /SCORING_UPDATE_IN_PROGRESS|REVIEW_SCORING_POLICY_REQUIRED/.test(draft.errorCode ?? '')
          )
            throw new Error('REVIEW_SCORING_POLICY_REQUIRED');
          const effective = await forDate(context, config, draft.values.localDate);
          if (effective.entryScoring && !draft.reviewedScoring)
            throw new Error('REVIEW_SCORING_POLICY_REQUIRED');
          validateSubmission(draft.values, draft, config);
          const values = draft.values;
          receipt = await options.entries.saveEntry(
            context,
            {
              ...(draft.originChannelId === 'admin-browser' ? { adminBrowser: true as const } : {}),
              ...(draft.entryId ? { entryId: draft.entryId } : {}),
              reference: {
                aoId: values.aoId,
                localDate: values.localDate,
                localStartTime: values.localStartTime,
                timezone: config.timezone,
                paxUserIds: values.paxUserIds,
                ...(values.offset ? { offset: values.offset } : {}),
              },
              ...(draft.reviewedScoring ? { reviewedScoring: draft.reviewedScoring } : {}),
              temperatureF: values.temperatureF,
              reason: draft.entryId ? 'Private entry correction' : 'Manual entry',
            },
            draft.expectedEntryVersion ?? 0,
            draft.configurationRevision,
            operationKey,
          );
        }
      } catch (error) {
        // A retry after a crash uses the same ledger receipt and cannot award credit twice.
        if (
          error instanceof Error &&
          /ENTRY_SAVE_CONFLICT_RETRY|RETRY_REQUIRED/.test(error.message)
        )
          throw error;
        const conflictId =
          error instanceof Error
            ? /^ENTRY_REFERENCE_CONFLICT:([0-9a-f-]{36})$/i.exec(error.message)?.[1]
            : undefined;
        let conflictLink: string | undefined;
        if (conflictId && options.entryLink) {
          try {
            conflictLink = await options.entryLink(context, conflictId);
          } catch {
            /* A pending summary still has the private edit-command fallback. */
          }
        }
        const { conflictLink: _previousLink, ...retained } = draft;
        const failure: EntryDraft = {
          ...retained,
          ...(conflictLink ? { conflictLink } : {}),
          status: 'editing',
          version: draft.version + 1,
          errorCode: error instanceof Error ? error.message.slice(0, 200) : 'SAVE_RETRY_REQUIRED',
        };
        await options.drafts.replace(context, draft, failure);
        throw error;
      }
      const saved: EntryDraft = {
        ...draft,
        status: receipt.outcome === 'duplicate' ? 'editing' : 'saved',
        ...(receipt.outcome === 'duplicate'
          ? { errorCode: `ENTRY_ALREADY_EXISTS:${receipt.entryId}` }
          : {}),
        receiptEntryId: receipt.entryId,
        duplicate: receipt.outcome === 'duplicate',
        version: draft.version + 1,
      };
      if (receipt.outcome === 'duplicate' && options.entryLink) {
        try {
          saved.conflictLink = await options.entryLink(context, receipt.entryId);
        } catch {
          /* The actionable entry ID remains available without a rendered summary. */
        }
      }
      await options.drafts.replace(context, draft, saved);
      return {
        draft: saved,
        entry: await options.entries.getEntry(context, receipt.entryId),
        duplicate: receipt.outcome === 'duplicate',
      };
    },
    async reopen(context: WorkspaceContext, id: string) {
      const draft = await options.drafts.get(context, id);
      await assertBrowserAdmin(context, draft.originChannelId);
      await options.assertActive(context);
      const config = await options.configuration.assertConfigured(context);
      return { draft, view: editorView(draft, config) };
    },
  };
}
