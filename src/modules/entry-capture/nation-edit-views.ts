import type { Block, KnownBlock, ModalView } from '@slack/types';
import { z } from 'zod';
import {
  actionBlock,
  button,
  inputBlock,
  plainText,
  sectionBlock,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { type NationEditOperation, nationEditRequestSchema } from './nation-edit-repository.ts';
import type { createNationEdits } from './nation-edits.ts';
import { type NationTarget, nationTargetSchema } from './nation-target.ts';

const common = { actorUserId: z.string(), expiresAt: z.number() };
export const nationViewMetadataSchema = z.discriminatedUnion('phase', [
  z.object({ ...common, phase: z.literal('temperature'), target: nationTargetSchema }),
  z.object({ ...common, phase: z.literal('confirm'), request: nationEditRequestSchema }),
  z.object({ ...common, phase: z.literal('result'), operationId: z.uuid() }),
  z.object({
    ...common,
    phase: z.literal('search'),
    generation: z.number().int().nonnegative().default(0),
    entryId: z.uuid(),
    entryVersion: z.number().int().positive(),
    channelId: z.string(),
    messageTs: z.string(),
    regionId: z.number().int().positive().optional(),
    regionName: z.string().max(300).optional(),
    aoId: z.number().int().positive().optional(),
    aoName: z.string().max(300).optional(),
    localDate: z.iso.date(),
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
    title: plainText('F3 Nation workout'),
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
        `*${escapeSlack(aoName)}* · ${date}\nEnter the actual air temperature. A changed value requires your explicit Save to add or correct Nation weather before Yeti accepts a scoring snapshot. Unchanged values do not write weather.`,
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
    `*${escapeSlack(workout.base.aoName)}* · ${workout.base.localDate} ${workout.base.localStartTime} ${escapeSlack(workout.base.timezone)}`,
    `*Temperature*: ${impact.temperatureF}°F · scored as ${impact.scoringTemperatureF}°F`,
    `*Points per PAX*: ${impact.pointsPerPax}`,
    `*Result channel*: <#${workout.base.destinationChannelId ?? workout.base.source.channelId}>`,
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
          `*Previously saved*: ${impact.before.workoutReference.localDate} ${impact.before.workoutReference.localStartTime} ${escapeSlack(impact.before.workoutReference.timezone)} · ${impact.before.temperatureSnapshot?.temperatureF ?? impact.before.temperatureF}°F · ${impact.before.pointsPerPax} points per PAX · ${impact.before.paxUserIds.length} PAX. The previous revision is retained.`,
        ]
      : []),
    request.temperatureF !== undefined &&
    (workout.weather.status !== 'available' ||
      request.temperatureF !== workout.weather.temperatureF)
      ? 'Save adds or corrects this temperature in Nation, preserving sibling metadata and original captured context, then confirms the stored result before accepting a new Yeti snapshot.'
      : 'Save adopts the displayed Nation facts. Existing Nation weather is preserved; no weather write is needed.',
  ];
  return modal(
    { phase: 'confirm', actorUserId, expiresAt: now + 30 * 60000, request },
    body.map(sectionBlock),
    'Save changes',
  );
}
export function nationSearchView(metadata: NationSearchMetadata) {
  return modal(
    metadata,
    [
      sectionBlock(
        'Choose the exact Nation workout to link. You can search any region, including regions outside this challenge. Review Nation temperature, local attendance and scoring before Save. Existing local temperatures are never uploaded automatically.',
      ),
      inputBlock(
        'nation_region',
        'Region',
        {
          type: 'external_select',
          action_id: 'yeti_nation_region',
          min_query_length: 0,
          placeholder: plainText('Search Nation regions'),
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
      inputBlock(
        'nation_date',
        'Workout date',
        { type: 'datepicker', action_id: 'yeti_nation_date', initial_date: metadata.localDate },
        true,
      ),
      ...(metadata.regionId && metadata.aoId
        ? [
            inputBlock(
              `nation_event_${metadata.regionId}_${metadata.aoId}_${metadata.localDate}_${metadata.generation}`,
              'Backblast',
              {
                type: 'external_select',
                action_id: 'yeti_nation_event',
                min_query_length: 0,
                placeholder: plainText('Choose the exact posted workout'),
              },
            ),
          ]
        : []),
    ],
    'Review workout',
  );
}
export function nationEditError(code: string): string {
  if (code.startsWith('NATION_SAVED_LOCAL_PENDING:'))
    return 'Nation has the saved data, but Yeti has not accepted a new scoring result. A season lock or changed facts may need review. Existing points remain intact; check the result or review again.';
  if (/LOCKED/.test(code)) return 'This season is locked. No new Yeti scoring facts were accepted.';
  if (/PERMISSION|UNAUTHORIZED|FORBIDDEN/.test(code))
    return 'You need current F3 Nation editor permission for this workout and local workspace access. No new Yeti scoring result was accepted.';
  const known: Record<string, string> = {
    NATION_WEATHER_CHANGED:
      'Nation weather changed after your preview. It was preserved. Review the current value before saving again.',
    NATION_WEATHER_ALREADY_PRESENT:
      'Nation already has a weather record. It was preserved. Review the current Nation weather before continuing.',
    NATION_WEATHER_REQUIRED:
      'This workout does not have usable Nation weather yet. Add a missing actual temperature to continue.',
    NATION_WRITE_UNCERTAIN:
      'Nation may have saved the temperature, but it could not be confirmed. Existing Yeti points remain intact. Check the Nation result; Yeti will not blindly resend this write.',
    NATION_WRITE_IN_PROGRESS:
      'A temperature save for this Nation workout is already in progress or awaiting confirmation. Check the existing result before starting another save.',
    NATION_WRITE_REJECTED:
      'Nation rejected the temperature update. Existing Yeti points remain intact.',
    NATION_EDITOR_EXPIRED: 'This editor has expired. Reopen it to review current Nation facts.',
    NO_LOCAL_ATTENDEES:
      'There are no verified local attendees for this workout. No new competition credit was created.',
    NATION_INSTANCE_ALREADY_LINKED:
      'This Nation workout is already linked to another Yeti entry. Open that entry instead.',
  };
  return (
    known[code] ??
    'The workout or configuration changed, or Nation could not be verified. No new Yeti scoring result was accepted. Reopen the editor to review current facts.'
  );
}
export function nationOperationView(
  actorUserId: string,
  row: NationEditOperation,
  link?: string,
  now = Date.now(),
) {
  const pending = ['pending', 'processing'].includes(row.status);
  const text =
    row.status === 'succeeded'
      ? `${row.remoteStarted ? 'Saved to Nation and Yeti.' : 'Nation facts linked to Yeti.'}${link ? ` <${link}|View entry>` : ' The thread summary may still be updating.'}`
      : pending
        ? 'Saving and confirming Nation data before accepting Yeti scoring. Check the result in a moment, or reopen it with /yeti nation.'
        : nationEditError(row.resultCode ?? 'NATION_EDIT_REVIEW_REQUIRED');
  return {
    ...modal(
      { phase: 'result', actorUserId, operationId: row.operationId, expiresAt: now + 24 * 3600000 },
      [
        sectionBlock(text),
        ...(!['succeeded'].includes(row.status)
          ? [
              actionBlock(
                button(
                  row.status === 'uncertain' ? 'Check Nation result' : 'Check result',
                  'yeti_nation_result',
                  row.operationId,
                ),
                ...(!pending && !(row.remoteStarted && !row.remoteComplete)
                  ? [button('Review again', 'yeti_nation_review_again', row.operationId)]
                  : []),
              ),
            ]
          : []),
      ],
    ),
    close: plainText(row.status === 'succeeded' ? 'Done' : 'Close'),
  };
}
export { option as nationOption };
