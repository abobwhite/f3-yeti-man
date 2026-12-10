import {
  displayPoints,
  displayRegionalTimestamp,
  displayTime,
  displayWorkoutDate,
} from '../../shared/date-format.ts';
import { actionBlock, button, sectionBlock } from '../../shared/slack-blocks.ts';
import type { Entry } from '../entry-ledger/entries.ts';

export interface SummaryState {
  entry: Entry;
  aoName: string;
  channelId: string;
  locked: boolean;
  warnings: readonly string[];
}
const escapeSlackText = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** A shared message disclosure, rendered with supported buttons and chat.update. */
export function renderSummary(
  { entry, aoName, locked, warnings }: SummaryState,
  details: { expanded?: boolean; revision?: number } = {},
) {
  const reference = entry.workoutReference;
  const body = [
    '*Yeti Man Entry*',
    `*${escapeSlackText(aoName)}* · ${displayWorkoutDate(reference.localDate)} · ${displayTime(reference.localStartTime, reference.timezone)}`,
    entry.temperatureSnapshot?.origin === 'f3-nation'
      ? `*Temperature*: ${entry.temperatureSnapshot.temperatureF}°F${Number.isInteger(entry.temperatureSnapshot.temperatureF) ? '' : ` · scored as ${entry.temperatureF}°F`} (${displayPoints(entry.pointsPerPax)}) · F3 Nation App`
      : `*Temperature*: ${entry.temperatureF}°F (${displayPoints(entry.pointsPerPax)}) · Not linked to F3 Nation App`,
    ...(entry.nationReference && entry.nationReference.timezone !== reference.timezone
      ? [
          `*AO local start*: ${displayWorkoutDate(entry.nationReference.localDate)} ${entry.nationReference.localStartTime} ${escapeSlackText(entry.nationReference.timezone)}`,
        ]
      : []),
    `*PAX*: ${entry.paxUserIds.length ? entry.paxUserIds.map((id) => `*<@${id}>*`).join(', ') : 'No remaining local attendees — no competition credit'}`,
    ...(entry.nationReference
      ? [
          'Weather and actual attendance synchronize from F3 Nation App while this season is unlocked. Use Modify temperature to correct temperature, or edit attendance in the F3 Nation App Backblast.',
        ]
      : []),
    ...warnings.map((warning) => `Warning: ${escapeSlackText(warning)}`),
    ...(entry.status === 'archived'
      ? [
          'Archived — excluded from competition credit.',
          ...(entry.archivedBy
            ? [
                `Archived by <@${entry.archivedBy}>${entry.archivedAt ? ` · ${displayRegionalTimestamp(entry.archivedAt, reference.timezone)}` : ''} · ${escapeSlackText(entry.archiveReason ?? '')}`,
              ]
            : []),
        ]
      : []),
    ...(locked ? ['Season locked — modifications unavailable.'] : []),
  ];
  const timestamp = (date: Date) => displayRegionalTimestamp(date, reference.timezone);
  const audit = [
    `    *Created by*: *<@${entry.createdBy}>* · ${timestamp(entry.createdAt)}`,
    `    *Last modified by*: *<@${entry.updatedBy}>* · ${timestamp(entry.updatedAt)}`,
    `    *Entry ID*: ${entry.entryId}`,
    `    *Timezone*: ${escapeSlackText(reference.timezone)}`,
  ];
  const sections = (text: string) => {
    const chunks: string[] = [];
    for (const word of text.split(/(?<=\s)/)) {
      if (word.length > 2900) throw new Error('SUMMARY_TOO_LARGE');
      if (!chunks.length || chunks[chunks.length - 1].length + word.length > 2900)
        chunks.push(word);
      else chunks[chunks.length - 1] += word;
    }
    return chunks.map(sectionBlock);
  };
  const fallback = [...body, ...audit].join('\n');
  const content = sections(body.join('\n'));
  if (fallback.length > 39_000 || content.length > 44) throw new Error('SUMMARY_TOO_LARGE');
  const expanded = details.expanded ?? false;
  const disclosure = {
    ...button(
      expanded ? 'More details ▾' : 'More details >',
      'yeti_entry_details',
      JSON.stringify({
        entryId: entry.entryId,
        revision: details.revision ?? 0,
        expanded: !expanded,
      }),
    ),
    accessibility_label: expanded
      ? 'Collapse entry audit details for everyone'
      : 'Expand entry audit details for everyone',
  };
  return {
    text: fallback,
    blocks: [
      ...content,
      actionBlock(disclosure),
      ...(expanded ? sections(audit.join('\n')) : []),
      ...(entry.status === 'active' && !locked
        ? [
            actionBlock(
              ...(!entry.nationReference
                ? [button('Modify', 'yeti_entry_modify', entry.entryId)]
                : []),
              button(
                entry.nationReference ? 'Modify temperature' : 'Link F3 Nation App',
                'yeti_nation_link',
                entry.entryId,
              ),
            ),
          ]
        : []),
    ],
  };
}

export function summaryLink(teamId: string, channelId: string, messageTs: string): string {
  return `slack://channel?team=${encodeURIComponent(teamId)}&id=${encodeURIComponent(channelId)}&message=${encodeURIComponent(messageTs)}`;
}

export function savedConfirmation(link?: string) {
  return {
    response_type: 'ephemeral' as const,
    text: link ? `Saved. <${link}|View entry>` : 'Saved; message update pending.',
  };
}
