import type { Block, KnownBlock, ModalView } from '@slack/types';
import { z } from 'zod';
import { displayPoints, displayWorkoutDate } from '../../shared/date-format.ts';
import {
  actionBlock,
  button,
  inputBlock,
  modalErrorBlock,
  plainText,
  sectionBlock,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { type NationEditOperation, nationEditRequestSchema } from './nation-edit-repository.ts';
import { nationEditFailureCode } from './nation-edit-rules.ts';
import type { createNationEdits } from './nation-edits.ts';
import { type NationTarget, nationTargetSchema } from './nation-target.ts';

const common = { actorUserId: z.string(), expiresAt: z.number() };
export const nationViewMetadataSchema = z.discriminatedUnion('phase', [
  z.object({ ...common, phase: z.literal('temperature'), target: nationTargetSchema }),
  z.object({ ...common, phase: z.literal('confirm'), request: nationEditRequestSchema }),
  z.object({ ...common, phase: z.literal('result'), operationId: z.uuid() }),
  z.object({ ...common, phase: z.literal('retry'), operationId: z.uuid() }),
  z.object({
    ...common,
    phase: z.literal('search'),
    creation: z.boolean().optional(),
    generation: z.number().int().nonnegative().default(0),
    entryId: z.uuid().optional(),
    entryVersion: z.number().int().positive().optional(),
    channelId: z.string(),
    messageTs: z.string().optional(),
    regionId: z.number().int().positive().optional(),
    regionName: z.string().max(300).optional(),
    aoId: z.number().int().positive().optional(),
    aoName: z.string().max(300).optional(),
    localDate: z.iso.date(),
    eventOption: z
      .object({
        value: z.string().regex(/^(?:unscheduled:)?[1-9]\d*$/),
        label: z.string().min(1).max(75),
      })
      .optional(),
  }),
]);
export type NationViewMetadata = z.infer<typeof nationViewMetadataSchema>;
export type NationSearchMetadata = Extract<NationViewMetadata, { phase: 'search' }>;
export function readNationViewMetadata(
  raw: string,
  actorUserId: string,
  now = Date.now(),
): NationViewMetadata {
  const metadata = nationViewMetadataSchema.parse(JSON.parse(raw));
  if (metadata.actorUserId !== actorUserId || metadata.expiresAt <= now)
    throw new Error('NATION_EDITOR_EXPIRED');
  return metadata;
}
const escapeSlack = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const option = (text: string, value: string) => ({ text: plainText(text.slice(0, 75)), value });
function modal(
  metadata: NationViewMetadata,
  blocks: (Block | KnownBlock)[],
  submit?: string,
): ModalView {
  return {
    type: 'modal' as const,
    callback_id: 'yeti_nation_editor',
    notify_on_close: true,
    title: plainText('F3 Nation App workout'),
    close: plainText('Cancel'),
    ...(submit ? { submit: plainText(submit) } : {}),
    private_metadata: JSON.stringify(metadata),
    blocks,
  };
}
export function nationTemperatureView(
  actorUserId: string,
  target: NationTarget,
  aoName: string,
  date: string,
  now = Date.now(),
  existingTemperature?: number,
) {
  const metadata: NationViewMetadata = {
    phase: 'temperature',
    actorUserId,
    target,
    expiresAt: now + 30 * 60000,
  };
  return modal(
    metadata,
    [
      sectionBlock(
        `*${escapeSlack(aoName)}* · ${displayWorkoutDate(date)}\nEnter the actual air temperature. Save updates the temperature in the F3 Nation App and updates Yeti Man points. Unchanged values leave the weather as it is.`,
      ),
      {
        ...textInputBlock(
          'nation_temperature',
          'Actual temperature (°F)',
          existingTemperature === undefined ? '' : String(existingTemperature),
        ),
        hint: plainText('−40 to 120°F. Decimals are supported, for example 20.5.'),
      },
    ],
    'Preview changes',
  );
}
export function nationConfirmationView(
  actorUserId: string,
  preview: Awaited<ReturnType<ReturnType<typeof createNationEdits>['preview']>>,
  now = Date.now(),
) {
  const { impact, workout, request } = preview;
  const body = [
    `*${escapeSlack(workout.base.aoName)}* · ${displayWorkoutDate(workout.base.localDate)} ${workout.base.localStartTime} ${escapeSlack(workout.base.timezone)}`,
    `*Temperature*: ${impact.temperatureF}°F${Number.isInteger(impact.temperatureF) ? '' : ` · scored as ${impact.scoringTemperatureF}°F`}`,
    `*Score*: ${displayPoints(impact.pointsPerPax)}`,
    `*Post Yeti Man entry to*: <#${workout.base.destinationChannelId ?? workout.base.source.channelId}>`,
    `*Local PAX*: ${
      impact.paxUserIds.length
        ? `${impact.paxUserIds.length} total · ${impact.paxUserIds
            .slice(0, 50)
            .map((id) => `<@${id}>`)
            .join(', ')}${impact.paxUserIds.length > 50 ? ' …' : ''}`
        : 'None — no new competition credit'
    }`,
    ...(impact.before
      ? [
          `*Previously saved*: ${displayWorkoutDate(impact.before.workoutReference.localDate)} ${impact.before.workoutReference.localStartTime} ${escapeSlack(impact.before.workoutReference.timezone)} · ${impact.before.temperatureSnapshot?.temperatureF ?? impact.before.temperatureF}°F · ${displayPoints(impact.before.pointsPerPax)} · ${impact.before.paxUserIds.length} PAX. The previous revision is retained.`,
        ]
      : []),
    request.temperatureF !== undefined &&
    (workout.weather.status !== 'available' ||
      request.temperatureF !== workout.weather.temperatureF)
      ? 'Save updates this temperature in the F3 Nation App, then updates Yeti Man points.'
      : 'Save links the workout using the current temperature and attendance from the F3 Nation App. The temperature will stay unchanged.',
  ];
  return modal(
    { phase: 'confirm', actorUserId, expiresAt: now + 30 * 60000, request },
    body.map(sectionBlock),
    'Save changes',
  );
}
export function addEntryView(): ModalView {
  return {
    type: 'modal',
    title: plainText('Add entry'),
    close: plainText('Cancel'),
    blocks: [
      actionBlock(
        button('Find a Backblast', 'yeti_add_entry_backblast'),
        button('Enter workout manually', 'yeti_add_entry_manual'),
      ),
    ],
  };
}

export const nationEventBlock = (metadata: NationSearchMetadata) =>
  `nation_event_${metadata.regionId}_${metadata.aoId}_${metadata.localDate}_${metadata.generation}`;
export const nationTimeBlock = (eventValue: string) => `nation_manual_time_${eventValue}`;

export function nationSearchView(metadata: NationSearchMetadata) {
  const selected = metadata.eventOption;
  return modal(
    metadata,
    [
      sectionBlock(
        metadata.creation
          ? 'Choose a region, AO, date and posted Backblast. Review its weather, local attendance and score before Save.'
          : 'Choose the exact F3 Nation App workout to link. You can search any region, including regions outside this challenge. Review F3 Nation App temperature, local attendance and scoring before Save. Existing local temperatures are never uploaded automatically.',
      ),
      inputBlock(
        'nation_region',
        'Region',
        {
          type: 'external_select',
          action_id: 'yeti_nation_region',
          min_query_length: 0,
          placeholder: plainText('Search F3 Nation App regions'),
          ...(metadata.regionId && metadata.regionName
            ? { initial_option: option(metadata.regionName, String(metadata.regionId)) }
            : {}),
        },
        true,
      ),
      ...(metadata.regionId
        ? [
            inputBlock(
              `nation_ao_${metadata.regionId}_${metadata.generation}`,
              'AO',
              {
                type: 'external_select',
                action_id: 'yeti_nation_ao',
                min_query_length: 0,
                placeholder: plainText('Choose an official AO'),
                ...(metadata.aoId && metadata.aoName
                  ? { initial_option: option(metadata.aoName, String(metadata.aoId)) }
                  : {}),
              },
              true,
            ),
          ]
        : []),
      ...(metadata.regionId && metadata.aoId
        ? [
            inputBlock(
              'nation_date',
              'Workout date',
              {
                type: 'datepicker',
                action_id: 'yeti_nation_date',
                initial_date: metadata.localDate,
              },
              true,
            ),
            inputBlock(
              nationEventBlock(metadata),
              'Backblast',
              {
                type: 'external_select',
                action_id: 'yeti_nation_event',
                min_query_length: 0,
                placeholder: plainText('Choose the exact posted workout'),
                ...(selected ? { initial_option: option(selected.label, selected.value) } : {}),
              },
              !!metadata.creation,
            ),
            ...(metadata.creation && selected?.value.startsWith('unscheduled:')
              ? [
                  inputBlock(nationTimeBlock(selected.value), 'Workout start time', {
                    type: 'external_select',
                    action_id: 'yeti_nation_manual_time',
                    min_query_length: 0,
                    placeholder: plainText('Select or type a local time'),
                  }),
                ]
              : []),
            ...(metadata.creation
              ? [
                  {
                    ...inputBlock('nation_destination', 'Post Yeti Man entry to', {
                      type: 'conversations_select',
                      action_id: 'yeti_nation_destination',
                      initial_conversation: metadata.channelId,
                      filter: {
                        include: ['public'] as const,
                        exclude_external_shared_channels: true,
                      },
                    }),
                    hint: plainText('Yeti Man posts the saved entry summary in this channel.'),
                  },
                ]
              : []),
          ]
        : []),
    ],
    'Review workout',
  );
}
export function nationEditError(code: string): string {
  if (code.startsWith('NATION_SAVED_LOCAL_PENDING:'))
    return `F3 Nation App has the saved data, but Yeti has not accepted a new scoring result. Existing points remain intact. ${nationEditError(code.slice('NATION_SAVED_LOCAL_PENDING:'.length))}`;
  code = nationEditFailureCode(new Error(code));
  if (/LOCKED/.test(code)) return 'This season is locked. No new Yeti scoring facts were accepted.';
  const known: Record<string, string> = {
    NATION_ENTRY_ALREADY_EXISTS:
      'This official workout already has a Yeti Man entry in this workspace. Open that entry to review or modify it.',
    REGIONAL_CONNECTION_REQUIRED:
      'An administrator must connect this workspace to the F3 Nation App before saving entries.',
    REGIONAL_CONNECTION_CHANGED:
      'The regional API key changed. Reopen the entry to review it with the current connection.',
    NATION_LOCAL_MEMBER_REQUIRED:
      'Your Slack account is not an eligible active member of this workspace. No new Yeti scoring result was accepted.',
    NATION_ACTOR_NOT_LINKED:
      'Your Slack account is not linked to a F3 Nation App user. Link the account in F3 Nation App, then reopen the editor. No new Yeti scoring result was accepted.',
    NATION_ACTOR_CHANGED:
      'Your Slack-to-F3 Nation App identity link changed during this save. Review the current account link and reopen the editor. No new Yeti scoring result was accepted.',
    NATION_IDENTITY_LOOKUP_FAILED:
      'Yeti could not look up your F3 Nation App identity. F3 Nation App may be temporarily unavailable; try again. No new Yeti scoring result was accepted.',
    NATION_IDENTITY_LOOKUP_DENIED:
      'F3 Nation App denied the app API key access to look up your Slack-to-F3 Nation App identity. Check the configured key and its identity-lookup access. No new Yeti scoring result was accepted.',
    NATION_IDENTITY_INVALID_RESPONSE:
      'F3 Nation App returned an unexpected identity lookup response. Yeti could not verify attribution; an integration fix may be needed. No new Yeti scoring result was accepted.',
    NATION_WRITE_AUTHORIZATION_DENIED:
      "F3 Nation App denied this update using the app's API key. Check that the configured key is valid and can edit backblasts in this AO. No new Yeti scoring result was accepted.",
    F3_API_WRITE_UNAUTHORIZED:
      'The F3 Nation App API key is not configured in Yeti. An app administrator must configure it before weather can be saved. No new Yeti scoring result was accepted.',
    F3_API_RATE_LIMITED:
      'F3 Nation App returned a rate limit. Wait briefly and try again. No new Yeti scoring result was accepted.',
    F3_API_UNAVAILABLE:
      'Yeti could not reach or complete a read from F3 Nation App. Please try again. No new Yeti scoring result was accepted.',
    F3_API_INVALID_RESPONSE:
      'Yeti received an unexpected F3 Nation App response. An integration fix may be needed. No new Yeti scoring result was accepted.',
    NATION_WEATHER_CHANGED:
      'F3 Nation App weather changed after your preview. It was preserved. Review the current value before saving again.',
    NATION_WEATHER_ALREADY_PRESENT:
      'F3 Nation App already has a weather record. It was preserved. Review the current F3 Nation App weather before continuing.',
    NATION_WEATHER_REQUIRED:
      'This workout does not have usable F3 Nation App weather yet. Add a missing actual temperature to continue.',
    NATION_WRITE_UNCERTAIN:
      'F3 Nation App may have saved the temperature, but it could not be confirmed. Existing Yeti points remain intact. Check the F3 Nation App result; Yeti will not blindly resend this write.',
    NATION_WRITE_IN_PROGRESS:
      'A temperature save for this F3 Nation App workout is already in progress or awaiting confirmation. Check the existing result before starting another save.',
    NATION_WRITE_REJECTED:
      'F3 Nation App rejected the temperature update. Existing Yeti points remain intact.',
    NATION_EDITOR_EXPIRED:
      'This editor has expired. Reopen it to review current F3 Nation App facts.',
    NATION_WORKOUT_TIME_REQUIRED:
      'Enter the workout’s local start time to attach an unscheduled Backblast.',
    NATION_EVENT_CHANGED:
      'The selected workout no longer matches this region, AO, or date. Select the workout again.',
    NATION_BACKBLAST_NOT_POSTED:
      'This workout no longer has an active, public Backblast in F3 Nation App. Select another workout.',
    NATION_BACKBLAST_CHANNEL_UNAVAILABLE:
      'F3 Nation App has no original Slack channel for this Backblast. Check its Slack channel mapping before trying again.',
    ACTUAL_ATTENDANCE_INCOMPLETE:
      'F3 Nation App lists fewer actual attendees than the Backblast reports. Check attendance in F3 Nation App, then try again.',
    EVENT_TIMEZONE_UNAVAILABLE:
      'Yeti could not determine this workout’s timezone. Check that its location in F3 Nation App has coordinates.',
    EVENT_TIMEZONE_AMBIGUOUS:
      'This workout’s location matches multiple timezones. Check its coordinates in F3 Nation App, then try again.',
    NO_LOCAL_ATTENDEES:
      'No eligible workspace members were found in this Backblast’s attendance. Check attendance and Slack account links in the F3 Nation App, or select another Backblast.',
    NATION_INSTANCE_ALREADY_LINKED:
      'This F3 Nation App workout is already linked to another Yeti entry. Open that entry instead.',
  };
  return (
    known[code] ??
    'The workout or configuration changed, or F3 Nation App could not be verified. No new Yeti scoring result was accepted. Reopen the editor to review current facts.'
  );
}
function nationErrorBlocks(message: string) {
  const alertLimit = 200;
  const sentenceEnd = message.lastIndexOf('. ', alertLimit - 1);
  const split =
    message.length <= alertLimit
      ? message.length
      : sentenceEnd >= 0
        ? sentenceEnd + 1
        : Math.max(1, message.lastIndexOf(' ', alertLimit));
  const details = message.slice(split).trimStart();
  return [
    { ...modalErrorBlock(message.slice(0, split)), block_id: 'nation_inline_error' },
    ...(details ? [{ ...sectionBlock(details), block_id: 'nation_inline_error_details' }] : []),
  ];
}

export function nationOperationView(
  actorUserId: string,
  row: NationEditOperation,
  link?: string,
  now = Date.now(),
) {
  const pending = ['pending', 'processing'].includes(row.status);
  const failed = !pending && row.status !== 'succeeded';
  const uncertain = row.remoteStarted && !row.remoteComplete;
  const needsAttendance =
    failed &&
    nationEditFailureCode(new Error(row.resultCode)) === 'NO_LOCAL_ATTENDEES' &&
    row.target.kind === 'direct';
  const text =
    row.status === 'succeeded'
      ? `Saved.${link ? ` <${link}|View entry>` : ' The entry summary is updating.'}`
      : pending
        ? 'Saving to the F3 Nation App and updating Yeti Man points…'
        : nationEditError(row.resultCode ?? 'NATION_EDIT_REVIEW_REQUIRED');
  return {
    ...modal(
      {
        phase: failed ? 'retry' : 'result',
        actorUserId,
        operationId: row.operationId,
        expiresAt: now + 24 * 3600000,
      },
      [
        ...(failed ? nationErrorBlocks(text) : [sectionBlock(text)]),
        ...(failed && row.temperatureF !== undefined
          ? [sectionBlock(`*Temperature*: ${row.temperatureF}°F`)]
          : []),
        ...(failed && !uncertain && !needsAttendance
          ? [actionBlock(button('Edit temperature', 'yeti_nation_review_again', row.operationId))]
          : []),
      ],
      failed && !needsAttendance
        ? uncertain
          ? 'Retry confirmation'
          : 'Try save again'
        : undefined,
    ),
    clear_on_close: true,
    close: plainText(row.status === 'succeeded' ? 'Done' : 'Close'),
  };
}

/** Preserve the editor and its unsaved value when a save or preview fails. */
export function nationInlineErrorView(
  view: ModalView,
  code: string,
  temperatureF?: number,
): ModalView {
  return {
    type: 'modal',
    title: view.title,
    callback_id: 'yeti_nation_editor',
    notify_on_close: true,
    close: view.close ?? plainText('Cancel'),
    ...(view.submit ? { submit: view.submit } : {}),
    private_metadata: view.private_metadata,
    blocks: [
      ...nationErrorBlocks(nationEditError(code)),
      ...view.blocks
        .filter(
          (b) =>
            b.block_id !== 'nation_inline_error' && b.block_id !== 'nation_inline_error_details',
        )
        .map((b) =>
          b.type === 'input' &&
          'element' in b &&
          b.block_id === 'nation_temperature' &&
          b.element.type === 'plain_text_input' &&
          temperatureF !== undefined
            ? { ...b, element: { ...b.element, initial_value: String(temperatureF) } }
            : b,
        ),
    ],
  };
}
export { option as nationOption };
