import { randomUUID } from 'node:crypto';
import type { App, BlockAction } from '@slack/bolt';
import type { Block, ModalView } from '@slack/types';
import { z } from 'zod';
import {
  actionBlock,
  button,
  inputBlock,
  modalErrorBlock,
  plainText,
  plainTextSections,
  sectionBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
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
    input: { requestId: string; previewId: string; reason: string; viewId?: string },
  ): Promise<unknown>;
  queueResume(
    c: WorkspaceContext,
    input: { requestId: string; operationId: string; viewId?: string },
  ): Promise<unknown>;
  operation?(c: WorkspaceContext, id: string): Promise<Recalculation>;
  latestOperation(c: WorkspaceContext, seasonId?: string): Promise<Recalculation | undefined>;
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
  returnToEditor?(c: WorkspaceContext, draftId: string, viewId: string): Promise<ModalView>;
  discardEditor?(c: WorkspaceContext, previewId: string, viewId: string): Promise<void>;
  publishOutcome?(c: WorkspaceContext, notice: string): Promise<void>;
}) {
  const { app, contexts, scoring, jobs } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  const noticeView = (message: string) => ({
    type: 'modal' as const,
    title: plainText('Scoring policy'),
    close: plainText('Close'),
    blocks: [sectionBlock(message)],
  });
  app.action<BlockAction>(
    /^yeti_scoring_(?:open|latest|status)$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!body.team?.id || !('trigger_id' in body)) return;
      await client.views.open({
        trigger_id: body.trigger_id,
        view: noticeView(
          'Open the affected season’s Modify editor on Home to edit temperature ranges and points or recover an update.',
        ),
      });
    },
  );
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
          view: preview.seasonId
            ? seasonScoringPreviewView(
                preview,
                meta.page,
                body.view.state?.values.reason?.value?.value ?? '',
              )
            : scoringPreviewView(preview, meta.page),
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
        let requestedOperationId: string | undefined;
        if (action.action_id === 'yeti_scoring_retry') {
          const retry = z
            .object({ id: z.uuid(), version: z.number().int().positive(), requestId: z.uuid() })
            .parse(JSON.parse(value ?? ''));
          const operationId = retry.id;
          requestedOperationId = operationId;
          await options.activation.queueResume(c, {
            requestId: `resume:${body.view.id}:${operationId}:${retry.version}:${retry.requestId}`,
            operationId,
            viewId: body.view.id,
          });
        } else
          page = z
            .object({ page: z.number().int().nonnegative() })
            .parse(JSON.parse(value ?? '')).page;
        const operation =
          requestedOperationId && options.activation.operation
            ? await options.activation.operation(c, requestedOperationId)
            : await options.activation.latestOperation(c);
        if (!operation) throw new Error('SCORING_OPERATION_NOT_FOUND');
        await client.views.update({
          view_id: body.view.id,
          hash: body.view.hash,
          view: operation.seasonId
            ? seasonScoringProgressView(operation)
            : scoringOperationView(operation, page),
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
  app.view('yeti_scoring_propose', async ({ ack }) => {
    await ack({
      response_action: 'update',
      view: noticeView(
        'This regional scoring form is obsolete. Your applied scores are unchanged. Open the affected season’s Modify editor on Home.',
      ),
    });
  });
  app.action<BlockAction>('yeti_scoring_back', async ({ ack, body, client }) => {
    await ack();
    if (!body.team?.id || !body.view || !options.returnToEditor) return;
    const action = body.actions[0];
    const id = z.uuid().parse(action && 'value' in action ? action.value : undefined);
    const c = await resolve(body.team.id, body.user.id);
    if (
      body.view.callback_id === 'yeti_scoring_review' &&
      body.view.private_metadata.startsWith('{')
    ) {
      const previewId = z.uuid().parse(JSON.parse(body.view.private_metadata).id);
      await scoring.cancel(c, previewId);
    }
    await client.views.update({
      view_id: body.view.id,
      hash: body.view.hash,
      view: await options.returnToEditor(c, id, body.view.id),
    });
  });
  app.view('yeti_scoring_review', async ({ ack, body, view }) => {
    try {
      const flow = view.private_metadata.startsWith('{')
        ? z
            .object({
              id: z.uuid(),
              page: z.number().int().nonnegative(),
              pages: z.number().int().positive(),
            })
            .parse(JSON.parse(view.private_metadata))
        : undefined;
      const previewId = flow?.id ?? z.uuid().parse(view.private_metadata);
      const c = await resolve(body.team?.id ?? '', body.user.id);
      const preview = await scoring.inspect(c, previewId);
      if (flow && flow.page + 1 < flow.pages) {
        await ack({
          response_action: 'update',
          view: seasonScoringPreviewView(preview, flow.page + 1),
        });
        return;
      }
      if ((flow || preview.status === 'reviewed') && options.activation) {
        const reason = view.state.values.reason?.value?.value?.trim() ?? '';
        if (!reason || reason.length > 500) {
          await ack({
            response_action: 'errors',
            errors: { reason: 'Enter a reason of 1–500 characters before applying.' },
          });
          return;
        }
        await options.activation.queueActivation(c, {
          requestId: `activate:${view.id}:${previewId}`,
          previewId,
          reason,
          ...(flow ? { viewId: view.id } : {}),
        });
      } else await jobs.queueReview(c, { requestId: `review:${view.id}`, previewId });
      await ack(
        flow
          ? {
              response_action: 'update',
              view: noticeView(
                `Applying changes for ${preview.seasonLabel ?? 'selected season'} (${preview.seasonStartDate} → ${preview.seasonEndDate})… This view updates automatically; publication is not complete.`,
              ),
            }
          : { response_action: 'clear' },
      );
    } catch {
      if (options.returnToEditor && view.private_metadata.startsWith('{')) {
        try {
          const id = z.uuid().parse(JSON.parse(view.private_metadata).editorDraftId);
          const c = await resolve(body.team?.id ?? '', body.user.id);
          const editor = await options.returnToEditor(c, id, view.id);
          await ack({
            response_action: 'update',
            view: {
              ...editor,
              blocks: [
                sectionBlock(
                  'The impact changed or expired. Your edits were kept. Preview again to review the current season and entries.',
                ),
                ...editor.blocks,
              ],
            },
          });
          return;
        } catch {
          /* A revoked or obsolete editor gets only generic guidance. */
        }
      }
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
        const previewId = z
          .uuid()
          .parse(
            view.private_metadata.startsWith('{')
              ? JSON.parse(view.private_metadata).id
              : view.private_metadata,
          );
        await scoring.cancel(c, previewId);
        await options.discardEditor?.(c, previewId, view.id);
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

/** Season-owned flow uses the same structured setup editor before reaching this impact view. */
export function seasonScoringPreviewView(preview: ScoringPreview, requestedPage = 0, reason = '') {
  const name = escapeSlackText(
    preview.seasonLabel ?? preview.seasons[0]?.selector ?? 'Selected season',
  );
  const lines = [
    ...(preview.seasonEdit
      ? [
          `*Season details*\nBefore: ${name} · ${preview.seasonStartDate} → ${preview.seasonEndDate}\nAfter: ${escapeSlackText(preview.seasonEdit.label)} · ${preview.seasonEdit.startDate} → ${preview.seasonEdit.endDate}`,
        ]
      : []),
    `*Before*\n${preview.oldBands.map((b) => `${b.minF} to ${b.maxF}°F · ${b.points} points`).join('\n')}`,
    `*After*\n${preview.policy.bands.map((b) => `${b.minF} to ${b.maxF}°F · ${b.points} points`).join('\n')}`,
    ...preview.seasons.flatMap((s) => [
      `*Impact*\n${s.impact.retainedEntries} retained entries (${s.impact.activeEntries} active)\nAttendance points: *${s.impact.oldTotal} → ${s.impact.newTotal}*`,
      ...s.impact.pax.map(
        (p) =>
          `<@${escapeSlackText(p.userId)}>\n*Points:* ${p.before.points} → ${p.after.points} · *Qualifying days:* ${p.before.days} → ${p.after.days}\n*Rank:* ${p.before.rank} → ${p.after.rank} · *Patch:* ${p.before.patch ? 'earned' : 'pending'} → ${p.after.patch ? 'earned' : 'pending'}`,
      ),
      ...s.impact.aos.map(
        (a) =>
          `*${escapeSlackText(preview.aoLabels?.[a.aoId] ?? 'Former AO')}*\n*Points:* ${a.oldPoints} → ${a.newPoints} · *Rank:* ${a.oldRank} → ${a.newRank}`,
      ),
    ]),
  ].flatMap((line) =>
    Array.from({ length: Math.ceil(line.length / 2500) }, (_, i) =>
      line.slice(i * 2500, (i + 1) * 2500),
    ),
  );
  const pages = Math.max(1, Math.ceil(lines.length / 8));
  const page = Math.min(Math.max(0, requestedPage), pages - 1);
  const metadata = JSON.stringify({
    id: preview._id,
    page,
    pages,
    editorDraftId: preview.editorDraftId,
  });
  return {
    type: 'modal' as const,
    callback_id: 'yeti_scoring_review',
    private_metadata: metadata,
    notify_on_close: true,
    title: plainText('Scoring impact'),
    close: plainText('Cancel'),
    submit: plainText(page + 1 < pages ? 'Next impact page' : 'Apply changes'),
    blocks: [
      sectionBlock(
        `*${name}*\n${preview.seasonStartDate} → ${preview.seasonEndDate}\n*Temperature ranges & points* · Impact page ${page + 1} of ${pages}`,
      ),
      ...lines.slice(page * 8, (page + 1) * 8).map(sectionBlock),
      actionBlock(
        ...(page > 0
          ? [
              button(
                'Previous impact page',
                'yeti_scoring_page_previous',
                JSON.stringify({ id: preview._id, page: page - 1 }),
              ),
            ]
          : []),
        ...(preview.editorDraftId
          ? [button('Back to edits', 'yeti_scoring_back', preview.editorDraftId)]
          : []),
      ),
      ...(page + 1 === pages
        ? [
            inputBlock('reason', 'Reason / comment', {
              type: 'plain_text_input',
              action_id: 'value',
              max_length: 500,
              ...(reason ? { initial_value: reason } : {}),
            }),
          ]
        : []),
    ],
  };
}
export function seasonScoringProgressView(operation: Recalculation) {
  const result = operation.status === 'completed';
  return {
    type: 'modal' as const,
    callback_id: 'yeti_scoring_progress',
    private_metadata: operation._id,
    title: plainText(result ? 'Scoring result' : 'Scoring progress'),
    close: plainText('Close'),
    blocks: [
      sectionBlock(
        `*${escapeSlackText(operation.seasonLabel ?? 'Selected season')}*\n${operation.seasonStartDate} → ${operation.seasonEndDate}\n*Temperature ranges & points*`,
      ),
      sectionBlock(
        result
          ? '🟢 *Success* — Changes published. New entries and reports use this season’s applied policy.'
          : operation.status === 'error'
            ? '🔴 *Failed* — Committed progress is retained. Retry this update after checking access.'
            : `*${operation.status === 'staging' ? 'Calculating' : 'Publishing'}…*\n${operation.seasons.reduce((n, s) => n + s.stagedCount, 0)} of ${operation.seasons.reduce((n, s) => n + s.expectedCount, 0)} entries calculated. This view updates automatically. Publication is not complete.`,
      ),
      ...(operation.status === 'error' && operation.retryCount < 5
        ? [
            actionBlock(
              button(
                'Retry changes',
                'yeti_scoring_retry',
                JSON.stringify({
                  id: operation._id,
                  version: operation.version,
                  requestId: randomUUID(),
                }),
              ),
            ),
          ]
        : []),
      ...(result && operation.seasonId
        ? [actionBlock(button('Edit season again', 'yeti_settings_season', operation.seasonId))]
        : []),
    ],
  };
}
