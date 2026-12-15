import type { KnownBlock, ModalView } from '@slack/types';
import { displayRegionalTimestamp, displayWorkoutDate } from '../../shared/date-format.ts';
import {
  actionBlock,
  button,
  inputBlock,
  modalErrorBlock,
  plainText,
  sectionBlock,
  sectionParagraphs,
  singleListView,
  textInputBlock,
} from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { Season } from '../entry-ledger/season-repository.ts';
import type { ReadyConfiguration } from '../workspace-foundation/configuration.ts';
import type { AutomationDraft } from './automation-drafts.ts';
import { type AutomationSection, nextOccurrence } from './automation-rules.ts';
import type { AutomationRun, ReportAutomation } from './automation-store.ts';
import { reportDefinitions } from './competition.ts';

export const automationHomeBlocks = () => [
  { type: 'divider' as const },
  sectionBlock('*Scheduled reports*\nChoose when and where Yeti Man results are posted.'),
  actionBlock(button('Manage reports', 'yeti_automation_open')),
];
export function automationStatusView(message: string, error?: 'error'): ModalView {
  return {
    type: 'modal',
    callback_id: 'yeti_automation_status',
    title: plainText('Scheduled reports'),
    close: plainText('Close'),
    blocks: [error ? modalErrorBlock(message) : sectionBlock(message)],
  };
}
export const automationOption = (text: string, value: string) => ({
  text: plainText(text.slice(0, 75)),
  value,
});
export const draftMetadata = (draft: AutomationDraft, extra = {}) =>
  JSON.stringify({ id: draft._id, version: draft.version, ...extra });
const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export function automationRunStatus(run: AutomationRun, jobStatus?: string) {
  if (jobStatus === 'succeeded') return 'sent';
  if (jobStatus === 'uncertain' || run.status === 'uncertain') return 'unknown';
  if (jobStatus === 'failed') return run.status === 'skipped' ? 'skipped' : 'failed';
  if (jobStatus === 'leased') return 'preparing';
  if (jobStatus === 'pending') return run.status === 'deferred' ? 'deferred' : 'queued';
  return jobStatus ?? run.status;
}
export function automationRunTime(run: AutomationRun) {
  const intended = `${displayWorkoutDate(run.occurrence.slice(0, 10))} @ ${run.occurrence.slice(11)} ${run.input.timezone}`;
  const resolved = displayRegionalTimestamp(run.scheduledAt, run.input.timezone);
  return intended === resolved ? intended : `${intended} → ${resolved}`;
}
export function automationRunDescription(code?: string) {
  const descriptions: Record<string, string> = {
    AUTOMATION_SENT: 'Posted successfully.',
    AUTOMATION_NOT_DUE: 'Waiting for the scheduled time.',
    AUTOMATION_PAUSED: 'Skipped because the report was paused or archived.',
    AUTOMATION_CHANGED: 'Skipped because the settings changed.',
    AUTOMATION_SUPERSEDED: 'Skipped in favor of the latest due run.',
    AUTOMATION_SEASON_NOT_STARTED: 'Waiting for the season to begin.',
    AUTOMATION_SEASON_ENDED: 'Skipped because the season ended.',
    AUTOMATION_OUTSIDE_REVISED_SEASON: 'Skipped because the season dates changed.',
    AUTOMATION_REFRESH_PENDING: 'Waiting for current, complete scoring results.',
    SLACK_RATE_LIMITED: 'Slack requested a delay; retrying while this run is eligible.',
    AUTOMATION_DELIVERY_WAIT: 'Waiting for the next channel delivery slot.',
    AUTOMATION_POST_UNKNOWN:
      'Slack did not confirm the post. Check the channel; this run will not resend automatically.',
    REMOTE_LEASE_EXPIRED:
      'The sending process stopped without confirmation. Check the channel; no automatic resend.',
    RETRY_EXHAUSTED:
      'Retry limit reached. Review settings; future scheduled runs remain independent.',
    AUTOMATION_BLOCKED_OR_OBSOLETE:
      'Blocked or outdated. Check setup, destination access and current schedule settings.',
  };
  return code
    ? (descriptions[code] ??
        'Review this run and the destination channel before changing the schedule.')
    : '';
}
export const automationStateLabel = (state: ReportAutomation['input']['state']) =>
  ({ enabled: '🟢 Enabled', paused: '🟡 Paused', archived: '⚪ Archived' })[state];

export function automationListView(
  rows: ReportAutomation[],
  seasons: Season[],
  now: Date,
  showArchived = false,
): ModalView {
  rows = rows.filter((r) => showArchived || r.input.state !== 'archived');
  return singleListView({
    type: 'modal' as const,
    callback_id: 'yeti_automation_list',
    private_metadata: JSON.stringify({ showArchived }),
    notify_on_close: true,
    title: plainText('Scheduled reports'),
    close: plainText('Close'),
    blocks: [
      actionBlock(
        button('Add report', 'yeti_automation_new'),
        button(
          showArchived ? 'Hide archived' : 'Show archived',
          'yeti_automation_filter',
          String(!showArchived),
        ),
      ),
      ...(!rows.length
        ? [
            sectionBlock(
              'No scheduled reports. Add one to choose reports, a season, channel and schedule.',
            ),
          ]
        : []),
      ...rows.map((r) => {
        const season = seasons.find((s) => s.seasonId === r.input.seasonId);
        const next =
          season && r.input.state === 'enabled' ? nextOccurrence(r.input, season, now) : undefined;
        return {
          ...sectionBlock(
            `*${escapeSlackText(r.input.name)}* · ${automationStateLabel(r.input.state)}\n${escapeSlackText(season?.label ?? 'Season unavailable')} · <#${r.input.channelId}>\n${r.input.frequency === 'weekly' ? `${days[r.input.weekday ?? 0]} ` : 'Daily '}${r.input.localTime} ${r.input.timezone}${next ? `\nNext: ${displayRegionalTimestamp(next.at, r.input.timezone)}` : ''}${!next && r.input.state === 'enabled' ? '\nNext: no eligible run within this season' : ''}${r.lastStatus ? `\n${escapeSlackText(r.lastStatus)}` : ''}`,
          ),
          accessory: button('Manage', 'yeti_automation_manage', r._id),
        };
      }),
    ],
  }) as ModalView;
}
function select(
  id: string,
  label: string,
  choices: ReturnType<typeof automationOption>[],
  value?: string,
  action = 'value',
) {
  return inputBlock(id, label, {
    type: 'static_select' as const,
    action_id: action,
    options: choices,
    ...(value === undefined ? {} : { initial_option: choices.find((o) => o.value === value) }),
  });
}
export function automationEditorView(
  d: AutomationDraft,
  catalog: { config: ReadyConfiguration; seasons: Season[] },
  error?: string,
): ModalView {
  const v = d.input;
  const season = catalog.seasons.find((s) => s.seasonId === v.seasonId);
  const sections = v.sections ?? [];
  return {
    type: 'modal',
    callback_id: 'yeti_automation_save',
    private_metadata: draftMetadata(d),
    title: plainText('Scheduled report'),
    close: plainText('Back'),
    submit: plainText('Save report'),
    notify_on_close: true,
    blocks: [
      ...(error ? [modalErrorBlock(error)] : []),
      sectionBlock('Enabling authorizes recurring posts through the selected season’s end date.'),
      inputBlock('name', 'Name', {
        type: 'plain_text_input',
        action_id: 'value',
        initial_value: v.name ?? '',
        max_length: 80,
      }),
      inputBlock('season', 'Season', {
        type: 'external_select',
        action_id: 'yeti_automation_season',
        min_query_length: 0,
        ...(season
          ? {
              initial_option: automationOption(season.label, season.seasonId),
            }
          : {}),
      }),
      inputBlock('channel', 'Destination channel', {
        type: 'conversations_select',
        action_id: 'value',
        filter: { include: ['public'], exclude_external_shared_channels: true },
        ...(v.channelId ? { initial_conversation: v.channelId } : {}),
      }),
      {
        ...select(
          'frequency',
          'Frequency',
          ['daily', 'weekly'].map((s) => automationOption(s === 'daily' ? 'Daily' : 'Weekly', s)),
          v.frequency,
          'yeti_automation_frequency',
        ),
        dispatch_action: true,
      },
      ...(v.frequency === 'weekly'
        ? [
            select(
              'weekday',
              'Day',
              days.map((s, i) => automationOption(s, String(i))),
              v.weekday === undefined ? undefined : String(v.weekday),
            ),
          ]
        : []),
      inputBlock('time', `Time (HH:mm, ${catalog.config.timezone})`, {
        type: 'plain_text_input',
        action_id: 'value',
        initial_value: v.localTime ?? '08:00',
        max_length: 5,
      }),
      select(
        'state',
        'State',
        ['paused', 'enabled'].map((s) =>
          automationOption(s === 'paused' ? 'Paused' : 'Enabled', s),
        ),
        v.state === 'enabled' ? 'enabled' : 'paused',
      ),
      sectionBlock('*Reports, in posting order*'),
      ...sections.flatMap((s, i) => [
        sectionBlock(
          `${i + 1}. *${reportDefinitions[s.type].title}* · ${escapeSlackText(s.aoId ? (catalog.config.aos.find((a) => a.aoId === s.aoId)?.name ?? 'Former AO') : 'Region')}\n${s.type === 'aos' ? 'All AOs' : `Top ${s.rowLimit}`} · ${s.details.join(', ') || 'Essential details'}`,
        ),
        actionBlock(
          button('Modify', 'yeti_automation_section', String(i)),
          ...(i ? [button('Move up', 'yeti_automation_up', String(i))] : []),
          ...(i + 1 < sections.length
            ? [button('Move down', 'yeti_automation_down', String(i))]
            : []),
          ...(sections.length > 1
            ? [
                Object.assign(button('Remove', 'yeti_automation_remove', String(i)), {
                  style: 'danger' as const,
                }),
              ]
            : []),
        ),
      ]),
      actionBlock(
        ...(sections.length < 4 ? [button('Add report section', 'yeti_automation_add')] : []),
        button('Preview', 'yeti_automation_preview'),
      ),
    ],
  };
}
export function automationSectionView(
  d: AutomationDraft,
  index: number,
  rootViewId: string,
  config: ReadyConfiguration,
  current: AutomationSection = d.input.sections?.[index] ?? {
    type: 'leaderboard',
    details: [],
    rowLimit: 20,
  },
): ModalView {
  const ao = config.aos.find((a) => a.aoId === current.aoId);
  const detailOptions = reportDefinitions[current.type].details.map((s) =>
    automationOption(
      (
        {
          days: 'Qualifying days',
          attendanceCount: 'Attendances',
          entries: 'Entry count',
          points: 'Points',
        } as Record<string, string>
      )[s],
      s,
    ),
  );
  return {
    type: 'modal',
    callback_id: 'yeti_automation_section_save',
    private_metadata: draftMetadata(d, { index, rootViewId }),
    title: plainText('Report section'),
    close: plainText('Back'),
    submit: plainText('Use section'),
    blocks: [
      {
        ...select(
          'report',
          'Report',
          Object.entries(reportDefinitions)
            .filter(([, r]) => r.schedulable)
            .map(([key, r]) => automationOption(r.title, key)),
          current.type,
          'yeti_automation_type',
        ),
        dispatch_action: true,
      },
      inputBlock(`ao_${current.type}`, 'Scope (AO required for AO Leaders)', {
        type: 'external_select',
        action_id: 'yeti_automation_scope',
        min_query_length: 0,
        initial_option: automationOption(ao?.name ?? 'Region', ao?.aoId ?? 'region'),
      }),
      {
        ...inputBlock(`details_${current.type}`, 'Additional details', {
          type: 'multi_static_select',
          action_id: 'value',
          options: detailOptions,
          ...(current.details.length
            ? {
                initial_options: detailOptions.filter((x) =>
                  current.details.includes(x.value as never),
                ),
              }
            : {}),
        }),
        optional: true,
      },
      textInputBlock(
        'rows',
        'PAX row limit (1–20; AO standings always include every AO)',
        String(current.rowLimit),
      ),
    ],
  };
}
export function automationPreviewView(
  d: AutomationDraft,
  message: { blocks: ModalView['blocks'] },
  next: string,
  error?: string,
): ModalView {
  return {
    type: 'modal',
    callback_id: 'yeti_automation_save',
    private_metadata: draftMetadata(d),
    title: plainText('Report preview'),
    submit: plainText('Save report'),
    close: plainText('Back'),
    notify_on_close: false,
    blocks: [
      ...(error ? [modalErrorBlock(error)] : []),
      sectionBlock(
        `*Destination*: <#${d.input.channelId}>\n*Schedule*: ${d.input.frequency === 'weekly' ? days[d.input.weekday ?? 0] : 'Daily'} at ${d.input.localTime} ${d.input.timezone}\n*State*: ${d.input.state}\n${next}`,
      ),
      sectionBlock('*Report content*'),
      { type: 'divider' },
      ...message.blocks,
      { type: 'divider' },
      sectionBlock('*End of report*'),
    ],
  };
}
export function automationManageView(
  r: ReportAutomation,
  runs: { run: AutomationRun; status: string; code?: string; ts?: string }[],
  showArchived = false,
): ModalView {
  const success = runs.find((item) => item.status === 'succeeded' || item.status === 'sent');
  const failure = runs.find(
    (item) => item.status === 'failed' || item.status === 'uncertain' || item.status === 'unknown',
  );
  const runTime = (item: typeof success) =>
    item
      ? displayRegionalTimestamp(
          item.run.finishedAt ?? item.run.scheduledAt,
          item.run.input.timezone,
        )
      : 'None';
  return singleListView({
    type: 'modal' as const,
    callback_id: 'yeti_automation_manage_view',
    private_metadata: JSON.stringify({ showArchived }),
    notify_on_close: true,
    title: plainText('Scheduled report'),
    close: plainText('Close'),
    submit: plainText('Back'),
    blocks: [
      sectionBlock(
        `*${escapeSlackText(r.input.name)}* · ${automationStateLabel(r.input.state)}\n<#${r.input.channelId}> · ${r.input.localTime} ${r.input.timezone}`,
      ),
      actionBlock(
        ...(r.input.state !== 'archived' ? [button('Modify', 'yeti_automation_edit', r._id)] : []),
        button('Duplicate', 'yeti_automation_duplicate', r._id),
        ...(r.input.state === 'enabled'
          ? [button('Pause', 'yeti_automation_pause', `${r._id}:${r.version}`)]
          : []),
        ...(r.input.state === 'paused'
          ? [button('Resume', 'yeti_automation_resume', `${r._id}:${r.version}`)]
          : []),
        ...(r.input.state === 'archived'
          ? [button('Unarchive', 'yeti_automation_unarchive', `${r._id}:${r.version}`)]
          : []),
        ...(r.input.state !== 'archived'
          ? [
              Object.assign(button('Archive', 'yeti_automation_archive', `${r._id}:${r.version}`), {
                style: 'danger' as const,
                confirm: {
                  title: plainText('Archive report?'),
                  text: plainText(
                    'This stops future posts and hides the report from the default list. You can unarchive it later.',
                  ),
                  confirm: plainText('Archive'),
                  deny: plainText('Cancel'),
                  style: 'danger' as const,
                },
              }),
            ]
          : []),
      ),
      sectionBlock(
        `*Last success*: ${runTime(success)}\n*Last failure / unknown*: ${runTime(failure)}`,
      ),
      sectionBlock(
        '*Run history*\nUnknown sends will not be retried automatically. Check the destination channel before making a new schedule. Fix blocked settings and enable future runs; missed runs are coalesced.',
      ),
      ...sectionParagraphs(
        runs.length
          ? runs.map(
              ({ run, status, code, ts }) =>
                `${automationRunTime(run)} · *${escapeSlackText(status)}*${run.late ? ' · Late' : ''}${code ? `\n${escapeSlackText(code)}` : ''}${ts ? ` · <slack://channel?team=${run.teamId}&id=${run.input.channelId}&message=${ts}|View post>` : ''}`,
            )
          : ['No runs yet.'],
      ),
    ],
  }) as ModalView;
}
