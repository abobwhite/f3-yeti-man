import { inputBlock as input, sectionBlock } from '../../shared/slack-blocks.ts';
import { slackCommand } from '../../shared/slack-command.ts';
import type { EntryDraft } from './drafts.ts';

export function historicalPaxBlocks(draft: EntryDraft) {
  const ids = draft.historicalPaxUserIds ?? [];
  if (ids.length > 800) throw new Error('EDITOR_ROSTER_TOO_LARGE');
  return ids.flatMap((_, index) => {
    if (index % 10) return [];
    const choices = ids
      .slice(index, index + 10)
      .map((id) => ({ text: { type: 'mrkdwn' as const, text: `<@${id}>` }, value: id }));
    const selected = choices.filter((option) => draft.values.paxUserIds.includes(option.value));
    return [
      {
        ...input(`historical_${index / 10}`, 'Saved PAX (uncheck to remove)', {
          type: 'checkboxes' as const,
          action_id: 'value',
          options: choices,
          ...(selected.length ? { initial_options: selected } : {}),
        }),
        optional: true,
      },
    ];
  });
}
export function reviewSections(text: string) {
  // Bound every block without splitting a Slack mention.
  const chunks: string[] = [];
  for (const word of text.split(' ')) {
    if (!chunks.length || chunks[chunks.length - 1].length + word.length > 2800) chunks.push(word);
    else chunks[chunks.length - 1] += ` ${word}`;
  }
  if (chunks.length > 5) throw new Error('EDITOR_ROSTER_TOO_LARGE');
  return chunks.map(sectionBlock);
}
export function editorErrorMessage(code: string, entryId?: string): string {
  if (
    /NATION_ENTRY_READ_ONLY|NATION_WEATHER_UPDATE_REQUIRED|NATION_ATTENDANCE_UPDATE_REQUIRED|NATION_EVENT_ATTACHMENT_REQUIRED/.test(
      code,
    )
  )
    return 'This entry synchronizes from F3 Nation App. Correct its weather and actual attendance in the F3 Nation App Backblast; Yeti will update it while the season is unlocked.';
  if (code === 'DRAFT_REVIEW_REQUIRED')
    return 'Your retained inputs were recovered into a fresh private form. Choose Review below to confirm current settings and the latest saved entry. Save becomes available after review.';
  if (/SCORING_UPDATE_IN_PROGRESS/.test(code))
    return 'A scoring update is in progress. Your proposed values are retained in this private form. After publication, review the current policy and points before saving again.';
  if (/REVIEW_SCORING_POLICY_REQUIRED/.test(code))
    return 'The scoring update completed or changed. Your proposed values are retained. Review current settings and points before saving again.';
  if (/ORIGIN_CHANGED/.test(code))
    return `The channel AO mapping changed. Reopen this saved entry with ${slackCommand()} edit ${entryId ?? '<entry ID>'} from the intended channel.`;
  if (/VERSION_CONFLICT|REVIEW_CURRENT_ENTRY/.test(code))
    return 'The saved entry may have changed. Proposed values are preserved. Review the latest saved entry and current settings before retrying; no changes have been committed.';
  if (/ENTRY_ALREADY_EXISTS|ENTRY_REFERENCE_CONFLICT/.test(code))
    return `Another entry already exists for that AO and workout time. No attendance was replaced. Review it privately with ${slackCommand()} edit ${code.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)?.[0] ?? '<entry ID>'}.`;
  if (/RETRY|SAVE_FAILED/.test(code))
    return 'The save could not be completed yet. Your complete proposed input is retained privately. Retry after checking current settings; no successful save is confirmed.';
  if (/SETUP_REQUIRED|INSTALLATION|AUTHORIZATION|NOT_ACTIVE/.test(code))
    return 'Current workspace access or setup does not allow saving. Your proposed values are retained privately. Restore access/setup before editing and retrying.';
  if (/ARCHIVED/.test(code)) return 'This entry is archived and cannot be modified.';
  if (/CONFIGURATION|CONFIG_VERSION/.test(code))
    return 'Settings changed. Your proposed values are preserved. Review current settings before saving again.';
  if (/EXPIRED/.test(code))
    return entryId
      ? `This private form expired. Reopen the saved entry with ${slackCommand()} edit ${entryId}.`
      : `This private form expired. Use ${slackCommand()} edit <entry ID> for a saved entry or ${slackCommand()} log for a new entry.`;
  if (/LOCKED/.test(code)) return 'The season is locked. Your proposed values have not been saved.';
  if (/eligible local|FORBIDDEN/.test(code))
    return 'Verify the AO, local PAX membership and channel access. No entry was saved.';
  if (/future/i.test(code))
    return 'Workout start cannot be in the future. Choose a date and time at or before now in your region.';
  if (/workout|WORKOUT|date|time|offset/i.test(code))
    return 'Review the workout date/time and season. If the local time repeats at DST, enter its UTC offset.';
  return 'Review the required fields, whole temperature (-40 to 120°F), and local PAX. No entry was saved.';
}

export function editorSubmissionErrors(code: string): Record<string, string> {
  const field = /offset/i.test(code)
    ? 'offset'
    : /future|workout|date|time/i.test(code)
      ? 'date'
      : 'temperature';
  return { [field]: editorErrorMessage(code) };
}
