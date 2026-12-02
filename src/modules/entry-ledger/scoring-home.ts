import { randomUUID } from 'node:crypto';
import type { App, BlockAction } from '@slack/bolt';
import type { Block } from '@slack/types';
import { z } from 'zod';
import { validateScoringBands } from '../../shared/scoring-bands.ts';
import {
  actionBlock,
  button,
  inputBlock,
  modalErrorBlock,
  plainText,
  plainTextSections,
  sectionBlock,
} from '../../shared/slack-blocks.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type {
  createWorkspaceContextProvider,
  WorkspaceContext,
} from '../workspace-foundation/context.ts';
import type { Recalculation } from './score-generations.ts';
import type { createScoringPreviewProvider } from './scoring-preview.ts';
import type { ScoringPreviewJobs } from './scoring-preview-jobs.ts';
import type { ScoringPreview } from './scoring-preview-repository.ts';
export function scoringAdminHomeBlocks() {
  return [
    actionBlock(
      button('Preview scoring policy', 'yeti_scoring_open'),
      button('Open latest scoring preview', 'yeti_scoring_latest'),
      button('Scoring update status', 'yeti_scoring_status'),
    ),
  ];
}
export function scoringProposalView(
  revision: number,
  bands: { minF: number; maxF: number; points: number }[],
) {
  const chunks = ['', '', ''];
  let index = 0;
  for (const band of bands) {
    const line = `${band.minF}, ${band.maxF}, ${band.points}`;
    if ((chunks[index]?.length ?? 0) + line.length + 1 > 2800) index++;
    if (index >= chunks.length) throw new Error('POLICY_INPUT_CAPACITY_EXCEEDED');
    chunks[index] += (chunks[index] ? '\n' : '') + line;
  }
  return scoringProposalForm(revision, chunks);
}

/** Reuse submitted text verbatim so validation never discards a private proposal. */
export function scoringProposalForm(revision: number, chunks: readonly string[], error?: string) {
  return {
    type: 'modal' as const,
    callback_id: 'yeti_scoring_propose',
    private_metadata: JSON.stringify({ revision }),
    title: plainText('Scoring proposal'),
    submit: plainText('Preview'),
    close: plainText('Cancel'),
    blocks: [
      ...(error ? [modalErrorBlock(error)] : []),
      sectionBlock(
        'Enter one band per line: minimum, maximum, points. Cover every whole °F from -40 through 120. Use continuation fields for long tables. Previewing saves a proposal; applied scores stay unchanged.',
      ),
      ...chunks.map((value, i) => ({
        ...inputBlock(
          `bands${i}`,
          i === 0 ? 'Temperature bands' : `Bands continued (${i + 1}, optional)`,
          {
            type: 'plain_text_input',
            action_id: 'value',
            multiline: true,
            max_length: 3000,
            ...(value ? { initial_value: value } : {}),
          },
        ),
        optional: i > 0,
      })),
    ],
  };
}

/** Only known domain messages are safe to echo; transport/database details stay private. */
export function scoringProposalNotice(error: unknown): string {
  const code = error instanceof Error ? error.message : '';
  if (
    error instanceof RangeError &&
    /^(Scoring bands leave a gap from -?\d{1,3}°F to -?\d{1,3}°F\.|Scoring bands overlap at -?\d{1,3}°F\.|A scoring band has reversed bounds\.|Scoring total exceeds safe integer limits\.)$/.test(
      code,
    )
  )
    return `${code} Correct the table and preview again. Your entries below were kept.`;
  if (code === 'Enter minimum, maximum, points as three whole numbers per line.')
    return `Could not preview. ${code} Your entries below were kept.`;
  if (['CONFIGURATION_REVISION_CONFLICT', 'SCORING_PREVIEW_STALE'].includes(code))
    return 'Configuration changed. Your table was kept below. Copy your proposed changes, then reopen scoring configuration to review the current policy before previewing again.';
  if (code === 'NOT_FOUND_OR_FORBIDDEN')
    return 'Your Yeti Man admin access is no longer available. Your table was kept below; check current admin access before reopening scoring configuration.';
  if (error instanceof z.ZodError)
    return 'Could not preview. Use whole temperatures from -40 to 120 and nonnegative safe integer points. Your table was kept below for correction.';
  return 'Could not preview. Check full -40..120 coverage and safe integer points/totals, then try again. Your table was kept below; applied scores have not changed.';
}

export function parsePolicyLines(text: string) {
  return text
    .trim()
    .split('\n')
    .map((line) => {
      const parts = line.split(',').map((x) => x.trim());
      if (parts.length !== 3 || parts.some((x) => !/^[-+]?\d+$/.test(x)))
        throw new Error('Enter minimum, maximum, points as three whole numbers per line.');
      return { minF: Number(parts[0]), maxF: Number(parts[1]), points: Number(parts[2]) };
    });
}
export function scoringPreviewView(preview: ScoringPreview, page = 0) {
  const lines = [
    `Proposal ${preview.policy._id} (revision ${preview.policy.revision}). Expires ${preview.expiresAt.toISOString()}.`,
    'PROPOSED ONLY — applied policy and scores remain unchanged until explicit confirmation. Review every impact page before confirming application.',
    `Current bands: ${preview.oldBands.map((b) => `${b.minF}..${b.maxF}=${b.points}`).join('; ')}`,
    `Proposed bands: ${preview.policy.bands.map((b) => `${b.minF}..${b.maxF}=${b.points}`).join('; ')}`,
    ...preview.seasons.flatMap((s) => [
      `${s.selector}: ${s.impact.retainedEntries} retained (${s.impact.activeEntries} active), attendance points ${s.impact.oldTotal} → ${s.impact.newTotal}.`,
      ...s.impact.pax.map(
        (p) =>
          `${s.selector} · ${p.userId}: points ${p.before.points} → ${p.after.points}; days ${p.before.days} → ${p.after.days}; rank ${p.before.rank} → ${p.after.rank}; patch ${p.before.patch ? 'earned' : 'pending'} → ${p.after.patch ? 'earned' : 'pending'}.`,
      ),
      ...s.impact.aos.map(
        (a) =>
          `${s.selector} · AO ${a.aoId}: points ${a.oldPoints} → ${a.newPoints}; rank ${a.oldRank} → ${a.newRank}.`,
      ),
      ...s.impact.entries.map(
        (e) =>
          `${s.selector} · Entry ${e.entryId} (${e.status}): ${e.oldPoints} → ${e.newPoints} points.`,
      ),
    ]),
    ...preview.excludedLockedSeasons.map(
      (s) =>
        `Excluded locked season ${s.selector}: ${s.retainedEntries} retained entries; scores stay unchanged.`,
    ),
  ];
  const pages = Math.max(1, Math.ceil(lines.length / 12));
  const current = Math.min(Math.max(0, page), pages - 1);
  const blocks: Block[] = plainTextSections(
    [
      `Proposal ${preview.policy._id} · Impact page ${current + 1} of ${pages} · proposed only`,
      ...lines.slice(current * 12, (current + 1) * 12),
    ].join('\n'),
  );
  if (pages > 1)
    blocks.push(
      actionBlock(
        ...[
          ...(current > 0
            ? [
                button(
                  'Previous',
                  'yeti_scoring_page_previous',
                  JSON.stringify({ id: preview._id, page: current - 1 }),
                ),
              ]
            : []),
          ...(current + 1 < pages
            ? [
                button(
                  'Next',
                  'yeti_scoring_page',
                  JSON.stringify({ id: preview._id, page: current + 1 }),
                ),
              ]
            : []),
        ],
      ),
    );
  if (preview.status === 'reviewed')
    blocks.push(
      inputBlock('reason', 'Reason for applying this policy', {
        type: 'plain_text_input',
        action_id: 'value',
        max_length: 500,
      }),
    );
  return {
    type: 'modal' as const,
    callback_id: 'yeti_scoring_review',
    private_metadata: preview._id,
    notify_on_close: true,
    title: plainText('Scoring impact'),
    submit: plainText(preview.status === 'reviewed' ? 'Confirm and apply' : 'Keep proposal'),
    close: plainText('Cancel'),
    blocks,
  };
}
export type ScoringActivationControls = {
  queueActivation(
    c: WorkspaceContext,
    input: { requestId: string; previewId: string; reason: string },
  ): Promise<unknown>;
  queueResume(
    c: WorkspaceContext,
    input: { requestId: string; operationId: string },
  ): Promise<unknown>;
  latestOperation(c: WorkspaceContext): Promise<Recalculation | undefined>;
};

export function scoringOperationView(operation: Recalculation, page = 0) {
  const pages = Math.max(1, Math.ceil(operation.seasons.length / 12));
  const current = Math.min(Math.max(0, page), pages - 1);
  const pending = operation.status !== 'completed';
  return {
    type: 'modal' as const,
    callback_id: 'yeti_scoring_progress',
    title: plainText('Scoring update'),
    close: plainText('Close'),
    blocks: [
      ...plainTextSections(
        [
          `Operation ${operation._id} · ${operation.status}`,
          pending
            ? `Applied regional policy: revision ${operation.publishedPolicyRevision}. Desired policy: revision ${operation.desiredPolicy.revision}. The update is not complete; affected entry mutations and season controls remain fenced.`
            : `Applied regional policy: revision ${operation.desiredPolicy.revision}. All affected seasons published. Reopen retained entry forms and review the current policy and points before saving.`,
          ...(operation.status === 'error'
            ? [
                'The update stopped before completion. Complete published generations remain available; unfinished work is still fenced. Retry resumes this same operation after checking current admin access.',
              ]
            : []),
          `Season progress · page ${current + 1} of ${pages}`,
          ...operation.seasons
            .slice(current * 12, (current + 1) * 12)
            .map(
              (season) =>
                `${season.seasonId}: ${season.stagedCount}/${season.expectedCount} entries staged · ${season.status}`,
            ),
        ].join('\n'),
      ),
      actionBlock(
        button('Refresh status', 'yeti_scoring_refresh', JSON.stringify({ page: current })),
        ...(current > 0
          ? [
              button(
                'Previous',
                'yeti_scoring_progress_previous',
                JSON.stringify({ page: current - 1 }),
              ),
            ]
          : []),
        ...(current + 1 < pages
          ? [button('Next', 'yeti_scoring_progress_next', JSON.stringify({ page: current + 1 }))]
          : []),
        ...(pending && (operation.status !== 'error' || operation.retryCount < 5)
          ? [
              button(
                operation.status === 'error' ? 'Retry this update' : 'Resume processing',
                'yeti_scoring_retry',
                JSON.stringify({
                  id: operation._id,
                  version: operation.version,
                  requestId: randomUUID(),
                }),
              ),
            ]
          : []),
      ),
    ],
  };
}
export function registerScoringHomeRuntime(options: {
  app: App;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  configuration: ReturnType<typeof createConfigurationProvider>;
  scoring: ReturnType<typeof createScoringPreviewProvider>;
  jobs: Pick<ScoringPreviewJobs, 'queueProposal' | 'queueReview'>;
  activation?: ScoringActivationControls;
  publishOutcome?(c: WorkspaceContext, notice: string): Promise<void>;
}) {
  const { app, contexts, configuration, scoring, jobs } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  const noticeView = (message: string) => ({
    type: 'modal' as const,
    title: plainText('Scoring policy'),
    close: plainText('Close'),
    blocks: [sectionBlock(message)],
  });
  app.action<BlockAction>('yeti_scoring_open', async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !('trigger_id' in body)) return;
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: noticeView('Loading scoring configuration…'),
    });
    if (!opened.view?.id) return;
    try {
      const c = await resolve(body.team.id, body.user.id);
      await contexts.requireAdmin(c);
      const config = await configuration.rawConfiguration(c);
      if (!config) throw new Error('SETUP_REQUIRED');
      await client.views.update({
        view_id: opened.view.id,
        view: scoringProposalView(config.revision, config.scoringBands),
      });
    } catch {
      await client.views.update({
        view_id: opened.view.id,
        view: noticeView(
          'Scoring configuration is unavailable. Complete setup and check current admin access, then reopen Home.',
        ),
      });
    }
  });
  app.action<BlockAction>('yeti_scoring_latest', async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !('trigger_id' in body)) return;
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: noticeView('Loading scoring preview…'),
    });
    if (!opened.view?.id) return;
    try {
      const c = await resolve(body.team.id, body.user.id);
      const preview = await scoring.latest(c);
      if (!preview) throw new Error('SCORING_PREVIEW_NOT_FOUND');
      await scoring.inspect(c, preview._id);
      await client.views.update({ view_id: opened.view.id, view: scoringPreviewView(preview) });
    } catch {
      await client.views.update({
        view_id: opened.view.id,
        view: noticeView(
          'No current scoring preview is available. Start a fresh scoring proposal from Home.',
        ),
      });
    }
  });
  app.action<BlockAction>(
    /^yeti_scoring_page(?:_previous|_next)?$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id || !body.view) return;
      const action = body.actions[0];
      try {
        const meta = z
          .object({ id: z.uuid(), page: z.number().int().nonnegative() })
          .parse(JSON.parse(action && 'value' in action ? (action.value ?? '') : ''));
        const preview = await scoring.inspect(await resolve(body.team.id, body.user.id), meta.id);
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: scoringPreviewView(preview, meta.page),
        });
      } catch {
        await client.views.update({
          view_id: body.view.id,
          view: {
            type: 'modal',
            title: plainText('Refresh required'),
            close: plainText('Close'),
            blocks: [
              sectionBlock(
                'This preview changed or expired. Reopen scoring configuration for a fresh preview.',
              ),
            ],
          },
        });
      }
    },
  );
  app.action<BlockAction>('yeti_scoring_status', async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !('trigger_id' in body)) return;
    const opened = await client.views.open({
      trigger_id: body.trigger_id,
      view: noticeView('Loading scoring update…'),
    });
    if (!opened.view?.id) return;
    try {
      const c = await resolve(body.team.id, body.user.id);
      await contexts.requireAdmin(c);
      const operation = await options.activation?.latestOperation(c);
      await client.views.update({
        view_id: opened.view.id,
        view: operation
          ? scoringOperationView(operation)
          : noticeView(
              'No scoring update is available. Open the latest scoring preview to review and confirm a policy change.',
            ),
      });
    } catch {
      await client.views.update({
        view_id: opened.view.id,
        view: noticeView(
          'Scoring status is unavailable. Check current admin access, then reopen Home.',
        ),
      });
    }
  });
  app.action<BlockAction>(
    /^yeti_scoring_(?:refresh|progress_previous|progress_next|retry)$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id || !body.view) return;
      try {
        const c = await resolve(body.team.id, body.user.id);
        await contexts.requireAdmin(c);
        const action = body.actions[0];
        const value = action && 'value' in action ? action.value : undefined;
        if (!options.activation) throw new Error('SCORING_ACTIVATION_UNAVAILABLE');
        let page = 0;
        if (action.action_id === 'yeti_scoring_retry') {
          const retry = z
            .object({ id: z.uuid(), version: z.number().int().positive(), requestId: z.uuid() })
            .parse(JSON.parse(value ?? ''));
          const operationId = retry.id;
          await options.activation.queueResume(c, {
            requestId: `resume:${body.view.id}:${operationId}:${retry.version}:${retry.requestId}`,
            operationId,
          });
        } else
          page = z
            .object({ page: z.number().int().nonnegative() })
            .parse(JSON.parse(value ?? '')).page;
        const operation = await options.activation.latestOperation(c);
        if (!operation) throw new Error('SCORING_OPERATION_NOT_FOUND');
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: scoringOperationView(operation, page),
        });
      } catch {
        await client.views.update({
          view_id: body.view.id,
          view: noticeView(
            'Could not refresh or retry this update. Its committed progress is retained. Reopen Home and check current admin access before retrying.',
          ),
        });
      }
    },
  );
  app.view('yeti_scoring_propose', async ({ ack, body, view }) => {
    let retained: { revision: number; chunks: string[] } | undefined;
    try {
      const meta = z
        .object({ revision: z.number().int().positive() })
        .parse(JSON.parse(view.private_metadata));
      const chunks = [0, 1, 2].map((i) =>
        z
          .string()
          .max(3000)
          .parse(view.state.values[`bands${i}`]?.value?.value ?? ''),
      );
      retained = { revision: meta.revision, chunks };
      const bands = validateScoringBands(parsePolicyLines(chunks.filter(Boolean).join('\n')));
      const c = await resolve(body.team?.id ?? '', body.user.id);
      await jobs.queueProposal(c, {
        requestId: `propose:${view.id}`,
        revision: meta.revision,
        bands,
      });
      await ack({ response_action: 'clear' });
    } catch (error) {
      await ack({
        response_action: 'update',
        view: retained
          ? scoringProposalForm(retained.revision, retained.chunks, scoringProposalNotice(error))
          : noticeView(
              'Could not preview. This form is stale or invalid. Reopen scoring configuration. Applied scores have not changed.',
            ),
      });
    }
  });
  app.view('yeti_scoring_review', async ({ ack, body, view }) => {
    try {
      const previewId = z.uuid().parse(view.private_metadata);
      const c = await resolve(body.team?.id ?? '', body.user.id);
      const preview = await scoring.inspect(c, previewId);
      if (preview.status === 'reviewed' && options.activation) {
        const reason = view.state.values.reason?.value?.value?.trim() ?? '';
        if (!reason || reason.length > 500) {
          await ack({
            response_action: 'errors',
            errors: { reason: 'Enter a reason of 1–500 characters before applying.' },
          });
          return;
        }
        await options.activation.queueActivation(c, {
          requestId: `activate:${view.id}`,
          previewId,
          reason,
        });
      } else await jobs.queueReview(c, { requestId: `review:${view.id}`, previewId });
      await ack({ response_action: 'clear' });
    } catch {
      await ack({
        response_action: 'update',
        view: noticeView(
          'Could not queue this scoring review. Reopen Home and check current admin access before retrying. Applied scores have not changed.',
        ),
      });
    }
  });
  app.view(
    { callback_id: 'yeti_scoring_review', type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        const c = await resolve(body.team?.id ?? '', body.user.id);
        await scoring.cancel(c, z.uuid().parse(view.private_metadata));
        await options.publishOutcome?.(
          c,
          'Scoring preview cancelled. Reopen scoring configuration for a new proposal.',
        );
      } catch {
        app.logger.info('Stale scoring preview close ignored.');
      }
    },
  );
}
