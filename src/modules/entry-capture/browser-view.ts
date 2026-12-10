import type { KnownBlock } from '@slack/types';
import { displayRegionalTimestamp } from '../../shared/date-format.ts';
import {
  actionBlock,
  button,
  plainText,
  sectionBlock,
  sectionParagraphs,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { AdminEntries, AdminEntryList } from '../entry-ledger/admin-entries.ts';
import type { BrowserState } from './browser-state.ts';
export const browserHomeBlocks = () => [
  { type: 'divider' as const },
  sectionBlock(
    '*Competition entries*\nBrowse entries, modify individual records, or archive and restore an entry.',
  ),
  actionBlock(button('Browse entries', 'yeti_browser_open')),
];
const option = (label: string, value: string) => ({ text: plainText(label.slice(0, 75)), value });
function select(label: string, id: string, values: string[], current: string) {
  return {
    ...sectionBlock(label),
    accessory: {
      type: 'static_select' as const,
      action_id: id,
      options: values.map((v) => option(v[0].toUpperCase() + v.slice(1), v)),
      initial_option: option(current[0].toUpperCase() + current.slice(1), current),
    },
  };
}
function external(label: string, id: string, value: string, text: string) {
  return {
    ...sectionBlock(label),
    accessory: {
      type: 'external_select' as const,
      action_id: id,
      min_query_length: 0,
      initial_option: option(text, value),
    },
  };
}
export function browserView(state: BrowserState, list: AdminEntryList, notice?: string) {
  const q = list.query;
  const season = list.seasons.find((s) => s.seasonId === q.season);
  const ao = list.config.aos.find((a) => a.aoId === q.aoId);
  const blocks: KnownBlock[] = [
    ...(notice ? [sectionBlock(escapeSlackText(notice))] : []),
    external(
      '*Season*',
      'yeti_browser_season',
      q.season,
      season?.label ?? (q.season === 'all' ? 'All seasons' : 'Choose season'),
    ),
    external(
      '*AO*',
      'yeti_browser_ao',
      q.aoId ?? 'all',
      ao?.name ?? (q.aoId ? 'Historical AO' : 'All AOs'),
    ),
    // Slack's native user picker omits historical deactivated members; use stored IDs instead.
    {
      ...sectionBlock(q.paxUserId ? `*PAX*: <@${q.paxUserId}>` : '*PAX*: All PAX'),
      accessory: {
        type: 'external_select',
        action_id: 'yeti_browser_pax',
        min_query_length: 0,
        placeholder: plainText(q.paxUserId ? 'Change PAX' : 'All PAX'),
      },
    },
    select('*Status*', 'yeti_browser_status', ['active', 'archived', 'all'], q.status),
    select('*Workout order*', 'yeti_browser_sort', ['newest', 'oldest'], q.sort),
    actionBlock(
      button('Clear AO / PAX', 'yeti_browser_clear', state._id),
      button('Refresh', 'yeti_browser_refresh', state._id),
    ),
    sectionBlock(
      list.selectionRequired
        ? 'Select a season to browse entries.'
        : `${list.total} matching entries${state.cursor ? ' · Continued at Slack capacity boundary' : ''}${list.nextCursor ? ' · This list exceeds Slack’s single-view capacity; continue below to see remaining entries.' : ''}.`,
    ),
    ...list.rows.map(({ entry, season, aoName }) => ({
      ...sectionBlock(
        `*${escapeSlackText(aoName)}* · ${displayRegionalTimestamp(entry.workoutReference.startAtUtc, entry.workoutReference.timezone)}\n${entry.temperatureSnapshot?.temperatureF ?? entry.temperatureF}°F · ${entry.pointsPerPax} points per PAX · ${entry.paxUserIds.length} PAX${
          entry.paxUserIds.length
            ? ` · ${entry.paxUserIds
                .slice(0, 3)
                .map((id) => `<@${id}>`)
                .join(', ')}${entry.paxUserIds.length > 3 ? '…' : ''}`
            : ''
        }\n${entry.status === 'archived' ? 'Archived' : 'Active'} · ${escapeSlackText(season.label)}${season.locked ? ' · 🔒 Locked' : ''}${season.pendingScoringOperationId ? ' · Scoring update pending (published scores)' : ''}`,
      ),
      accessory: button(
        'View',
        'yeti_browser_detail',
        JSON.stringify({ stateId: state._id, entryId: entry.entryId }),
      ),
    })),
    ...(!list.rows.length && !list.selectionRequired
      ? [
          sectionBlock(
            'No entries match these filters. Clear AO / PAX or change season and status.',
          ),
        ]
      : []),
    ...(list.nextCursor
      ? [
          actionBlock(
            button(
              'Continue list',
              'yeti_browser_continue',
              JSON.stringify({ stateId: state._id, cursor: list.nextCursor }),
            ),
          ),
        ]
      : []),
  ];
  if (blocks.length > 100) throw new Error('BROWSER_TOO_LARGE');
  return {
    type: 'modal' as const,
    callback_id: 'yeti_browser',
    title: plainText('Competition entries'),
    close: plainText('Close'),
    private_metadata: state._id,
    blocks,
  };
}
export function browserDetail(
  state: BrowserState,
  detail: Awaited<ReturnType<AdminEntries['detail']>>,
) {
  const { entry: e, season, aoName } = detail;
  const editable = !season.locked && !season.pendingScoringOperationId;
  return {
    type: 'modal' as const,
    callback_id: 'yeti_browser_detail_view',
    title: plainText('Competition entry'),
    close: plainText('Close'),
    private_metadata: state._id,
    blocks: [
      sectionBlock(
        `*${escapeSlackText(aoName)}*\n${displayRegionalTimestamp(e.workoutReference.startAtUtc, e.workoutReference.timezone)}\n${e.temperatureSnapshot?.temperatureF ?? e.temperatureF}°F · ${e.pointsPerPax} points per PAX\n${escapeSlackText(season.label)} · ${e.status === 'archived' ? 'Archived — excluded from competition' : 'Active'}${season.locked ? ' · 🔒 Locked (read-only)' : ''}`,
      ),
      ...sectionParagraphs([
        `*PAX (${e.paxUserIds.length})*: ${e.paxUserIds.map((id) => `<@${id}>`).join(', ') || 'No local attendees'}`,
      ]),
      ...(e.archivedBy && e.archivedAt
        ? [
            sectionBlock(
              `Archived by <@${e.archivedBy}> · ${displayRegionalTimestamp(e.archivedAt, e.workoutReference.timezone)}\n${escapeSlackText(e.archiveReason ?? '')}`,
            ),
          ]
        : []),
      ...(season.pendingScoringOperationId
        ? [
            sectionBlock(
              'Scoring update in progress — showing published scores. Entry changes are temporarily unavailable.',
            ),
          ]
        : []),
      ...(e.nationReference
        ? [
            sectionBlock(
              'Weather and attendance come from the F3 Nation App. Modify temperature here; update attendance and workout details in the F3 Nation App.',
            ),
          ]
        : []),
      actionBlock(button('Back to entries', 'yeti_browser_back', state._id)),
      ...(editable
        ? [
            actionBlock(
              ...(e.status === 'active'
                ? [
                    button(
                      e.nationReference ? 'Modify temperature' : 'Modify',
                      'yeti_browser_modify',
                      JSON.stringify({ stateId: state._id, entryId: e.entryId }),
                    ),
                  ]
                : []),
              button(
                e.status === 'active' ? 'Archive' : 'Restore',
                'yeti_browser_lifecycle',
                JSON.stringify({ stateId: state._id, entryId: e.entryId }),
              ),
            ),
          ]
        : []),
    ],
  };
}
export function lifecycleView(
  stateId: string,
  detail: Awaited<ReturnType<AdminEntries['detail']>>,
  operationKey: string,
  error?: string,
) {
  const { entry, aoName } = detail;
  const action = entry.status === 'active' ? 'archive' : 'restore';
  return {
    type: 'modal' as const,
    callback_id: 'yeti_browser_confirm',
    title: plainText(action === 'archive' ? 'Archive entry' : 'Restore entry'),
    close: plainText('Cancel'),
    submit: plainText(action === 'archive' ? 'Confirm archive' : 'Confirm restore'),
    notify_on_close: true,
    private_metadata: JSON.stringify({
      stateId,
      entryId: entry.entryId,
      expectedVersion: entry.version,
      action,
      operationKey,
    }),
    blocks: [
      ...(error ? [sectionBlock(escapeSlackText(error))] : []),
      sectionBlock(
        `*${escapeSlackText(aoName)}*\n${displayRegionalTimestamp(entry.workoutReference.startAtUtc, entry.workoutReference.timezone)}\n${entry.pointsPerPax} points per PAX · ${entry.paxUserIds.length} PAX\n${action === 'archive' ? 'This removes this entry’s competition credit. The entry and its history are retained.' : 'This restores this entry’s competition credit once.'} The F3 Nation App Backblast is unchanged.`,
      ),
      textInputBlock('reason', 'Reason for this change'),
    ],
  };
}
export function browserError(error: unknown) {
  const code = error instanceof Error ? error.message : '';
  if (/FORBIDDEN/.test(code)) return 'Current Yeti Man admin access is required.';
  if (/SCORING_UPDATE/.test(code))
    return 'A scoring update is in progress. Refresh after it finishes.';
  if (/LOCKED/.test(code)) return 'The season is locked. Entries remain read-only.';
  if (/VERSION|CONFLICT/.test(code))
    return 'This entry changed. Refresh and review its current values before trying again.';
  if (/EXPIRED/.test(code))
    return 'This browser view expired or no longer matches. Reopen Browse entries from Home.';
  if (/FILTER_INVALID/.test(code))
    return 'That filter is unavailable in this workspace. Choose a retained AO or PAX.';
  return 'The entry was not changed. Reopen Browse entries from Home and try again.';
}
