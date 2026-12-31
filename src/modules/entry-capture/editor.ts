import type { Block } from '@slack/types';
import { z } from 'zod';
import { timeOption } from '../../shared/clock-times.ts';
import { displayPoints } from '../../shared/date-format.ts';
import {
  actionBlock,
  button,
  inputBlock as input,
  modalErrorBlock,
  plainText,
  sectionBlock,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { slackCommand } from '../../shared/slack-command.ts';
import { parseTemperature, pointsForTemperature } from '../entry-ledger/scoring.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import type { EditorValues, EntryDraft } from './drafts.ts';
import {
  editorErrorMessage,
  editorSubmissionErrors,
  historicalPaxBlocks,
  reviewSections,
} from './editor-fields.ts';

export { editorErrorMessage } from './editor-fields.ts';

import { assertEditOrigin } from './modify.ts';

export function localToday(now: Date, timezone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    })
      .formatToParts(now)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function scheduleTimes(
  config: ReadyConfiguration,
  aoId: string,
  localDate: string,
): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return [];
  const weekday = new Date(`${localDate}T12:00:00Z`).getUTCDay();
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][
    weekday
  ] as keyof ReadyConfiguration['aos'][number]['schedule'];
  return config.aos.find((ao) => ao.aoId === aoId)?.schedule[day] ?? [];
}
export const draftMetadata = z.object({ id: z.uuid(), version: z.number().int().positive() });
export function readMetadata(value: string) {
  return draftMetadata.parse(JSON.parse(value));
}
const fieldState = z
  .object({
    value: z.string().nullable().optional(),
    selected_date: z.string().nullable().optional(),
    selected_time: z.string().nullable().optional(),
    selected_users: z.array(z.string()).nullable().optional(),
    selected_options: z
      .array(z.object({ value: z.string() }))
      .nullable()
      .optional(),
    selected_option: z.object({ value: z.string() }).nullable().optional(),
    type: z.string().optional(),
  })
  .passthrough();
const stateSchema = z.record(z.string(), z.record(z.string(), fieldState));
export function readEditorValues(raw: unknown, draft: EntryDraft): EditorValues {
  const state = stateSchema.parse(raw);
  const field = (id: string) => state[id]?.manual_field ?? state[id]?.value;
  const aoField = field('ao');
  const aoId =
    aoField?.selected_option === null ? '' : (aoField?.selected_option?.value ?? draft.values.aoId);
  if (draft.fixedAoId && aoId !== draft.fixedAoId) throw new Error('FIXED_AO_REQUIRED');
  const historical = draft.historicalPaxUserIds ?? [];
  const retained = historical.flatMap((_, index) => {
    if (index % 10) return [];
    const selected = field(`historical_${index / 10}`)?.selected_options;
    if (selected === undefined)
      return historical
        .slice(index, index + 10)
        .filter((id) => draft.values.paxUserIds.includes(id));
    const ids = (selected ?? []).map((option) => option.value);
    if (ids.some((id) => !historical.slice(index, index + 10).includes(id)))
      throw new Error('HISTORICAL_PAX_INVALID');
    return ids;
  });
  return {
    aoId,
    localDate:
      field('date')?.selected_date === null
        ? ''
        : (field('date')?.selected_date ?? draft.values.localDate),
    localStartTime:
      field(`time_${draft.timeGeneration}`)?.selected_option === null ||
      field(`time_${draft.timeGeneration}`)?.selected_time === null
        ? ''
        : (field(`time_${draft.timeGeneration}`)?.selected_option?.value ??
          field(`time_${draft.timeGeneration}`)?.selected_time ??
          draft.values.localStartTime),
    temperatureF: field('temperature')
      ? (field('temperature')?.value ?? '')
      : draft.values.temperatureF,
    paxUserIds: [
      ...new Set([
        ...(field('pax')
          ? (field('pax')?.selected_users ?? [])
          : draft.values.paxUserIds.filter((id) => !historical.includes(id))),
        ...retained,
      ]),
    ],
    offset: field('offset') ? (field('offset')?.value ?? '') : draft.values.offset,
  };
}
export function refreshDraft(
  draft: EntryDraft,
  values: EditorValues,
  changedBlockId: string,
  config: ReadyConfiguration,
  now: Date,
): EntryDraft {
  if (
    !config.aos.some(
      (ao) => (ao.active || ao.aoId === draft.originalAoId) && ao.aoId === values.aoId,
    ) &&
    values.aoId
  )
    throw new Error('AO_NOT_CONFIGURED');
  const userTime =
    draft.timeOrigin === 'user' ||
    changedBlockId.startsWith('time_') ||
    values.localStartTime !== draft.values.localStartTime;
  let timeOrigin = draft.timeOrigin;
  let timeGeneration = draft.timeGeneration;
  if (userTime) timeOrigin = values.localStartTime ? 'user' : 'required';
  else if (values.aoId !== draft.values.aoId || values.localDate !== draft.values.localDate) {
    const times = scheduleTimes(config, values.aoId, values.localDate);
    values = { ...values, localStartTime: times.length === 1 ? times[0] : '' };
    timeOrigin = times.length === 1 ? 'schedule' : 'required';
    timeGeneration++;
  }
  return {
    ...draft,
    values,
    timeOrigin,
    timeGeneration,
    version: draft.version + 1,
    expiresAt: new Date(now.getTime() + 30 * 60_000),
  };
}
export function validateSubmission(
  values: EditorValues,
  draft: EntryDraft,
  config: ReadyConfiguration,
) {
  assertEditOrigin(draft, config);
  if (draft.fixedAoId && values.aoId !== draft.fixedAoId) throw new Error('FIXED_AO_REQUIRED');
  if (
    !config.aos.some(
      (ao) => (ao.active || ao.aoId === draft.originalAoId) && ao.aoId === values.aoId,
    )
  )
    throw new Error('AO_NOT_CONFIGURED');
  parseTemperature(values.temperatureF);
  z.array(z.string().regex(/^[A-Z][A-Z0-9]+$/))
    .min(1)
    .parse(values.paxUserIds);
  z.string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .parse(values.localDate);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(values.localStartTime))
    throw new Error('WORKOUT_TIME_REQUIRED');
  if (values.offset && !/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(values.offset))
    throw new Error('WORKOUT_OFFSET_INVALID');
}
export function editorView(draft: EntryDraft, config: ReadyConfiguration) {
  const aos = config.aos.filter((ao) => ao.active || ao.aoId === draft.originalAoId);
  if (aos.length === 0 || aos.length > 100) throw new Error('AO_CONFIGURATION_LIMIT');
  const choices = aos.map((ao) => ({ text: plainText(ao.name.slice(0, 75)), value: ao.aoId }));
  const selected = choices.find((option) => option.value === draft.values.aoId);
  let scoringPreview = 'Enter a whole actual temperature to calculate points.';
  try {
    if (config.seasonScoringResolved && !config.entryScoring)
      throw new Error('WORKOUT_OUTSIDE_CONFIGURED_SEASONS');
    scoringPreview = `At this temperature, current settings award ${displayPoints(pointsForTemperature(parseTemperature(draft.values.temperatureF), config.scoringBands))}.`;
  } catch {
    /* Incomplete form values are expected. */
  }
  const requiresReview = draft.errorCode === 'DRAFT_REVIEW_REQUIRED' || !!draft.reviewTarget;
  return {
    type: 'modal' as const,
    callback_id: requiresReview ? 'yeti_manual_review_submit' : 'yeti_manual_submit',
    notify_on_close: true,
    private_metadata: JSON.stringify({ id: draft._id, version: draft.version }),
    title: plainText('Yeti Man entry'),
    submit: plainText(
      requiresReview ? (draft.reviewTarget ? 'Use reviewed versions' : 'Review') : 'Save',
    ),
    close: plainText(draft.originChannelId === 'admin-browser' ? 'Back' : 'Cancel'),
    blocks: [
      sectionBlock(
        `Save closes this form after the request is accepted, before competition credit is confirmed. Yeti Man will send you a private result. If needed, run ${slackCommand()} resume ${draft._id} to check your save or recover your inputs.`,
      ),
      ...(config.scoringUpdate
        ? [
            sectionBlock(
              'Scoring update in progress. Entry changes are fenced. Your private input is retained; review current policy and points after publication.',
            ),
          ]
        : []),
      sectionBlock(
        `${config.regionName.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')} · ${config.timezone}\n${scoringPreview}`,
      ),
      ...(draft.errorCode
        ? [
            modalErrorBlock(editorErrorMessage(draft.errorCode, draft.entryId)),
            ...(draft.conflictLink
              ? [sectionBlock(`<${draft.conflictLink}|View existing entry>`)]
              : []),
            ...(draft.reviewTarget ? reviewSections(draft.reviewTarget.summary) : []),
            actionBlock(
              button(
                draft.entryId
                  ? draft.reviewTarget
                    ? 'Use reviewed versions'
                    : 'Review latest saved entry'
                  : 'Review current settings',
                'yeti_manual_review',
              ),
            ),
          ]
        : []),
      ...(draft.fixedAoId
        ? [
            sectionBlock(
              `AO: ${
                config.aos
                  .find((ao) => ao.aoId === draft.fixedAoId)
                  ?.name.replaceAll('&', '&amp;')
                  .replaceAll('<', '&lt;')
                  .replaceAll('>', '&gt;') ?? 'Unavailable'
              }`,
            ),
          ]
        : [
            input(
              'ao',
              'AO',
              {
                type: 'static_select' as const,
                action_id: 'manual_field',
                options: choices,
                ...(selected ? { initial_option: selected } : {}),
              },
              true,
            ),
          ]),
      input(
        'date',
        'Workout date',
        {
          type: 'datepicker' as const,
          action_id: 'manual_field',
          initial_date: draft.values.localDate,
        },
        true,
      ),
      input(
        `time_${draft.timeGeneration}`,
        `Workout start time (${config.timezone})`,
        {
          type: 'external_select' as const,
          min_query_length: 0,
          placeholder: plainText('Choose a time or type HH:mm'),
          action_id: 'manual_field',
          ...(timeOption(draft.values.localStartTime, config.timezone)
            ? { initial_option: timeOption(draft.values.localStartTime, config.timezone) }
            : {}),
        },
        true,
      ),
      sectionBlock(
        draft.timeOrigin === 'schedule'
          ? 'Time default: AO schedule. Review before Save.'
          : draft.timeOrigin === 'user'
            ? 'Time: user entry; retained across AO/date changes.'
            : 'No unique schedule default. Choose and confirm the workout start time.',
      ),
      input('temperature', 'Actual starting temperature °F (-40 to 120)', {
        type: 'plain_text_input' as const,
        action_id: 'value',
        initial_value: draft.values.temperatureF,
        placeholder: plainText('Temperature at the start of the workout'),
      }),
      ...historicalPaxBlocks(draft),
      {
        ...input('pax', draft.entryId ? 'Add PAX attendance' : 'PAX attendance', {
          type: 'multi_users_select' as const,
          action_id: 'value',
          ...(draft.values.paxUserIds.some((id) => !draft.historicalPaxUserIds?.includes(id))
            ? {
                initial_users: draft.values.paxUserIds.filter(
                  (id) => !draft.historicalPaxUserIds?.includes(id),
                ),
              }
            : {}),
        }),
        ...(draft.entryId ? { optional: true } : {}),
      },
      textInputBlock(
        'offset',
        'UTC offset (only required for repeated DST times, e.g. -06:00)',
        draft.values.offset,
        false,
        true,
      ),
      sectionBlock(
        'Only selected, verified local PAX receive points. Unresolved attendees/FNGs without local Slack IDs receive no credit until added through Modify.',
      ),
    ],
  };
}
export function privateStatusView(
  text: string,
  level?: 'error',
  recovery?: Pick<EntryDraft, '_id' | 'version'> & Partial<Pick<EntryDraft, 'status'>>,
) {
  return {
    type: 'modal' as const,
    callback_id: 'yeti_manual_status',
    title: plainText('Yeti Man entry'),
    close: plainText('Close'),
    ...(recovery
      ? { private_metadata: JSON.stringify({ id: recovery._id, version: recovery.version }) }
      : {}),
    blocks: [
      level === 'error' ? modalErrorBlock(text) : sectionBlock(text),
      ...(recovery
        ? [
            actionBlock(
              button(
                recovery.status === 'queued' ? 'Check save result' : 'Back / Edit inputs',
                'yeti_manual_recover',
              ),
            ),
          ]
        : []),
    ],
  };
}

export function editorSubmissionResponse(code: string) {
  if (code === 'DRAFT_EXPIRED' || code === 'DRAFT_EXPIRED_OR_STALE') {
    const message =
      code === 'DRAFT_EXPIRED'
        ? `*This private form has expired*\nNo entry was saved. Close this window and use \`${slackCommand()} log\` to open a fresh form, or \`${slackCommand()} edit <entry ID>\` to reopen a saved entry.`
        : '*This private form is no longer current*\nThis Save attempt was not accepted. Another submission may already be processing. Check the saved summary, or close this window and reopen the entry.';
    return {
      response_action: 'update' as const,
      view: privateStatusView(message, 'error'),
    };
  }
  return { response_action: 'errors' as const, errors: editorSubmissionErrors(code) };
}

/** A failed context lookup must not echo another actor's draft or discard Slack's current inputs. */
export function retainedEditorError(
  view: {
    private_metadata: string;
    blocks: Block[];
    callback_id?: string;
    close?: ReturnType<typeof plainText> | null;
  },
  code: string,
) {
  const requiresReview = view.callback_id === 'yeti_manual_review_submit';
  return {
    type: 'modal' as const,
    callback_id: requiresReview ? 'yeti_manual_review_submit' : 'yeti_manual_submit',
    notify_on_close: true,
    private_metadata: view.private_metadata,
    title: plainText('Yeti Man entry'),
    submit: plainText(requiresReview ? 'Review' : 'Save'),
    close: view.close ?? plainText('Cancel'),
    blocks: [
      modalErrorBlock(editorErrorMessage(code)),
      ...view.blocks.filter(
        (block) =>
          typeof block === 'object' && block !== null && 'type' in block && block.type !== 'alert',
      ),
    ].slice(0, 100),
  };
}
