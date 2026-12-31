import type { Block, InputBlock, ModalView } from '@slack/types';
import { defaultChallengeThreshold } from '../../../shared/challenge-threshold.ts';
import { displayPoints, displayTime, displayWorkoutDate } from '../../../shared/date-format.ts';
import { regionLocalDate } from '../../../shared/season-selector.ts';
import {
  actionBlock,
  button,
  headerBlock,
  inputBlock,
  modalErrorBlock,
  plainText,
  plainTextSections,
  sectionBlock,
  sectionParagraphs,
  singleListView,
} from '../../../shared/slack-blocks.ts';
import {
  escapeSlackText,
  formActions,
  formDate,
  formNumber,
  formText,
  selectMenu,
} from '../../../shared/slack-form-blocks.ts';
import { adminEditorBlocks } from '../admin-editor.ts';
import { regionKeyInput } from '../region-connection-view.ts';
import { days, steps, timezones, type Wizard } from './model.ts';
import type { ConfigurationDraft } from './repository.ts';

const btn = (label: string, action: string, value?: string) =>
  button(label, `wizard_${action}`, value);
const removeBtn = (label: string, action: string, value: string) => ({
  ...btn(label, action, value),
  style: 'danger' as const,
});
const text = (value: string) => escapeSlackText(value);
const find = <T extends { id: string }>(items: T[], id: string | undefined): T => {
  const v = items.find((x) => x.id === id);
  if (!v) throw new Error('ITEM_NOT_FOUND');
  return v;
};
function workoutRows(workouts: Wizard['content']['aos'][number]['workouts'], timezone: string) {
  return days.flatMap(([day, label]) =>
    workouts
      .filter((w) => w.day === day)
      .sort((left, right) => left.time.localeCompare(right.time))
      .map((w) => [label, displayTime(w.time, timezone)] as const),
  );
}
/** Shared field blocks for first setup, standalone edits and read-only season views. */
export function settingsEditorBlocks(d: ConfigurationDraft): Block[] {
  const { content: c, route: r } = d;
  const blocks: Block[] = [];
  if (r.step === 'region') {
    const regionId = c.f3NationRegionId;
    const fallback = `Region #${regionId}`;
    const regionLabel =
      regionId && c.regionName !== fallback ? `${c.regionName} (#${regionId})` : c.regionName;
    const choices = [...timezones];
    if (!choices.some((t) => t.value === c.timezone))
      choices.push({ value: c.timezone, label: c.timezone });
    blocks.push(
      ...(d.regionLocked
        ? [sectionBlock(`*F3 Nation App region*\n${text(regionLabel)}`)]
        : [
            inputBlock('f3_region', 'F3 Nation App region', {
              type: 'external_select',
              action_id: 'wizard_field_region',
              min_query_length: 2,
              placeholder: plainText('Search F3 Nation App regions'),
              ...(c.f3NationRegionId
                ? {
                    initial_option: {
                      text: plainText(`${c.regionName.slice(0, 50)} (#${c.f3NationRegionId})`),
                      value: String(c.f3NationRegionId),
                    },
                  }
                : {}),
            }),
          ]),
      ...(d.regionConnection
        ? [
            regionKeyInput(d.regionConnection.connected),
            sectionBlock(
              'Use an F3 Nation App key with edit access to this region. Next saves any key you enter so the app can load AOs. Your other changes are saved on confirmation.',
            ),
          ]
        : []),
      sectionBlock(
        'AOs and workout schedules come from F3 Nation App. Confirm the competition timezone below.',
      ),
      ...(d.scoringReadOnly
        ? [
            sectionBlock(
              `*Timezone*\n${text(c.timezone)}\nTimezone changes require a separate migration once entries exist.`,
            ),
          ]
        : [inputBlock('timezone', 'Timezone', selectMenu('value', choices, c.timezone))]),
    );
  }
  if (r.step === 'aos') {
    blocks.push(
      sectionBlock(
        'Map each F3 Nation App workout AO to a public workspace channel. Names and schedules are read from F3 Nation App.',
      ),
    );
    const summaries = c.aos.map(
      (a) =>
        `*${text(a.name)}*${a.active ? '' : ' · Inactive'}\n${a.channelId ? `<#${a.channelId}>` : 'Choose a channel'} · ${a.workouts.length} workouts`,
    );
    // Leave room for navigation/errors within Slack's 100-block modal limit.
    if (c.aos.length <= 90) {
      for (const [index, a] of c.aos.entries()) {
        const row = {
          ...sectionBlock(summaries[index]),
          accessory: btn('Edit AO', 'edit_ao', a.id),
        };
        blocks.push(row);
      }
    } else {
      for (let i = 0; i < c.aos.length; i += 5)
        blocks.push(
          ...plainTextSections(
            c.aos
              .slice(i, i + 5)
              .map(
                (a) =>
                  `${a.name}${a.active ? '' : ' · Inactive'}\n${a.channelId || 'Choose a channel'} · ${a.workouts.length} workouts`,
              )
              .join('\n\n'),
          ),
        );
      blocks.push(
        formActions(
          selectMenu(
            'wizard_edit_ao',
            c.aos.map((a) => ({ value: a.id, label: a.name.slice(0, 75) })),
          ),
        ),
      );
    }
  }
  if (r.step === 'ao-editor') {
    const a = find(c.aos, r.id);
    const rows = workoutRows(a.workouts, c.timezone);
    blocks.push(
      sectionBlock(`*${text(a.name)}* · F3 Nation App AO #${a.f3NationAoId}`),
      ...(d.scoringReadOnly && a.persisted
        ? [
            sectionBlock(
              `*AO channel*\n<#${a.channelId}>\nExisting channel mappings require a separate migration once entries exist.`,
            ),
          ]
        : [
            inputBlock('ao_channel', 'AO channel', {
              type: 'channels_select',
              action_id: 'value',
              placeholder: plainText('Choose an existing AO channel'),
              ...(a.channelId ? { initial_channel: a.channelId } : {}),
            }),
          ]),
      sectionBlock(
        'Choose a public workspace channel and invite Yeti Man into it. Verify any suggested channel before confirming.',
      ),
      sectionBlock('*Workouts*'),
      ...(rows.length
        ? plainTextSections(rows.map((row) => row.join(' · ')).join('\n'))
        : [
            sectionBlock(
              'No recurring workout schedule in F3 Nation App. Enter a time when collecting an entry.',
            ),
          ]),
    );
  }
  if (r.step === 'seasons') {
    blocks.push(
      sectionBlock(
        'Seasons cannot overlap. Seasons with recorded entries or a lock cannot be removed.',
      ),
    );
    for (const season of c.seasons)
      blocks.push(
        sectionBlock(
          `*${text(season.label || 'New season')}*${season.locked ? ' · Locked' : ''}\n${text(displayWorkoutDate(season.startDate || 'Choose start'))} → ${text(displayWorkoutDate(season.endDate || 'Choose end'))}`,
        ),
        actionBlock(
          btn('Edit season', 'edit_season', season.id),
          ...(!season.locked ? [removeBtn('Remove season', 'remove_season', season.id)] : []),
        ),
      );
    blocks.push(actionBlock(btn('Add season', 'add_season')));
  }
  if (r.step === 'administrators') blocks.push(...adminEditorBlocks(d.admins?.adminUserIds ?? []));
  if (r.step === 'season-editor') {
    const s = find(c.seasons, r.id);
    if (s.locked)
      blocks.push(
        sectionBlock(
          `*${text(s.label)}*\n${displayWorkoutDate(s.startDate)} → ${displayWorkoutDate(s.endDate)}\nPoints to complete the challenge: ${s.completionThreshold ?? defaultChallengeThreshold}\nThis season is locked; its saved values are read-only.`,
        ),
      );
    else
      blocks.push(
        formText('season_label', 'Season label', s.label, 'Winter 2026–2027'),
        formDate('season_start', 'Start date', s.startDate),
        formDate('season_end', 'End date', s.endDate),
        formNumber(
          'season_completion_threshold',
          'Points to complete the challenge',
          String(s.completionThreshold ?? defaultChallengeThreshold),
        ),
      );
    blocks.push(actionBlock(btn('Temperature ranges & points', 'season_scoring')));
    if (s.version > 0 && !s.locked && d.mode === 'standalone')
      blocks.push(actionBlock(removeBtn('Remove season', 'remove_current_season', s.id)));
    if (s.version > 0)
      blocks.push(
        actionBlock(
          button(s.locked ? 'Unlock season' : 'Lock season', 'yeti_season_edit_lock', s.id),
        ),
      );
  }
  if (r.step === 'scoring') {
    const selected = c.seasons.find((s) => s.id === d.selectedSeasonId);
    if (selected)
      blocks.push(
        sectionBlock(
          `*${text(selected.label)}* · ${displayWorkoutDate(selected.startDate)} → ${displayWorkoutDate(selected.endDate)}${selected.locked ? ' · Locked (read-only)' : ''}`,
        ),
      );
    if (c.seasons.length > 1)
      blocks.push(
        formActions({
          type: 'external_select',
          action_id: 'wizard_select_scoring_season',
          min_query_length: 0,
          placeholder: plainText('Choose a season'),
          ...(selected
            ? {
                initial_option: {
                  text: plainText((selected.label || 'New season').slice(0, 75)),
                  value: selected.id,
                },
              }
            : {}),
        }),
      );
    if (d.scoringReadOnly)
      blocks.push(
        sectionBlock(
          'Scoring is read-only because entries exist. Unlock this season explicitly before changing its ranges and points.',
        ),
      );
    else
      blocks.push(
        sectionBlock(
          'Temperature bounds may be negative whole numbers (−40°F to 120°F). Ranges must cover each whole temperature exactly once. Points must be whole numbers of 0 or more.',
        ),
      );
    const bands = c.bands;
    const rangeText = (b: (typeof bands)[number]) =>
      `${b.minF || '…'} to ${b.maxF || '…'}°F · ${displayPoints(b.points || '…')}`;
    if (d.scoringReadOnly) blocks.push(...sectionParagraphs(bands.map(rangeText)));
    else {
      for (const b of bands) {
        const remove = {
          ...removeBtn('Remove Range', 'remove_band', b.id),
          accessibility_label: 'Remove scoring range',
        };
        blocks.push(
          // Native top-level inputs participate in Slack's unsaved-form close warning.
          formNumber(`band:${b.id}:minF`, 'Min °F', b.minF),
          formNumber(`band:${b.id}:maxF`, 'Max °F', b.maxF),
          formNumber(`band:${b.id}:points`, 'Points', b.points),
          actionBlock(remove),
        );
      }
    }
    if (!d.scoringReadOnly)
      blocks.push(
        formActions({ ...btn('Add Range', 'add_band'), accessibility_label: 'Add scoring range' }),
      );
  }
  if (r.step === 'band-editor') {
    const b = find(c.bands, r.id);
    for (const [key, label] of [
      ['minF', 'Minimum temperature °F'],
      ['maxF', 'Maximum temperature °F'],
      ['points', 'Points'],
    ] as const)
      blocks.push(formNumber(`band:${b.id}:${key}`, label, b[key]));
  }
  if (r.step === 'integrations') {
    blocks.push(
      sectionBlock(`Automatic Backblast replies: *${c.replies ? 'On' : 'Off'}*`),
      actionBlock(btn(`Turn ${c.replies ? 'Off' : 'On'}`, 'toggle_replies')),
    );
    const source: InputBlock = {
      ...inputBlock('source_user', 'F3 Nation App user', {
        type: 'users_select',
        action_id: 'value',
        placeholder: plainText('Choose the F3 Nation App user'),
        ...(c.sourceUserId ? { initial_user: c.sourceUserId } : {}),
      }),
      optional: !c.replies,
      hint: plainText(
        'Choose the F3 Nation App/bot account. Required when automatic replies are On.',
      ),
    };
    const downrange: InputBlock = {
      ...inputBlock('downrange_channel', 'Downrange channel', {
        type: 'channels_select',
        action_id: 'value',
        placeholder: plainText('Choose a downrange channel'),
        ...(c.downrangeChannelId ? { initial_channel: c.downrangeChannelId } : {}),
      }),
      optional: true,
      hint: plainText(
        'Choose a public workspace channel and invite Yeti Man. Leave empty to disable downrange capture.',
      ),
    };
    blocks.push(source, downrange);
  }
  if (r.step === 'review') {
    const today = regionLocalDate(new Date(), c.timezone);
    const eligible = c.seasons
      .filter((season) => !season.locked && season.startDate <= today)
      .slice(0, 100);
    if (d.mode === 'initial-setup' && eligible.length) {
      const backfill: InputBlock = {
        ...inputBlock(
          'backfill_season',
          'Import past workouts',
          selectMenu(
            'value',
            eligible.map((s) => ({
              value: s.id,
              label: s.label.slice(0, 75),
            })),
            d.backfillSeasonId,
          ),
        ),
        optional: true,
        hint: plainText(
          'Choose a started season to import in the background. Yeti Man will DM you when the import finishes or needs attention. Leave blank to skip.',
        ),
      };
      blocks.push(backfill);
    }
    blocks.push(
      sectionBlock(
        `*${text(c.regionName)}*\nTimezone: ${text(timezones.find((t) => t.value === c.timezone)?.label ?? c.timezone)}\n${c.aos.filter((a) => a.active).length} active AOs · ${c.seasons.length} seasons · ${c.bands.length} scoring bands\nAutomatic Backblast replies: ${c.replies ? 'On' : 'Off'}${c.sourceUserId ? `\nF3 F3 Nation App user: <@${c.sourceUserId}>` : ''}\nDownrange channel: ${c.downrangeChannelId ? `<#${c.downrangeChannelId}>` : 'Disabled'}`,
      ),
    );
    const details = [
      ...c.aos.map(
        (a) =>
          `*${text(a.name)}*${a.active ? '' : ' · Inactive'} · <#${a.channelId}>\n${workoutRows(
            a.workouts,
            c.timezone,
          )
            .map((row) => row.join(' · '))
            .join('\n')}`,
      ),
      ...c.seasons.map(
        (s) =>
          `*${text(s.label)}*${s.locked ? ' · Locked' : ''}\n${displayWorkoutDate(s.startDate)} → ${displayWorkoutDate(s.endDate)}\nPoints to complete the challenge: ${s.completionThreshold ?? defaultChallengeThreshold}\n${(s.scoringBands ?? []).map((b) => `${b.minF} to ${b.maxF}°F · ${displayPoints(b.points)}`).join('\n')}`,
      ),
      ...(d.admins
        ? [
            `*Designated administrators*\n${d.admins.adminUserIds.map((id) => `<@${id}>`).join(', ')}`,
          ]
        : []),
      ...c.bands.map((b) => `${b.minF}°F to ${b.maxF}°F · ${displayPoints(b.points)}`),
    ].flatMap((detail) =>
      Array.from({ length: Math.ceil(detail.length / 2500) }, (_, i) =>
        detail.slice(i * 2500, (i + 1) * 2500),
      ),
    );
    blocks.push(...details.map(sectionBlock));
    blocks.push(
      sectionBlock(
        'Confirm saves all reviewed settings together and closes this window. The app Home tab shows the result; a failed save offers Continue draft. Cancel leaves current configuration unchanged. Use Back to revise settings.',
      ),
    );
  }
  return blocks;
}
export function wizardView(d: ConfigurationDraft): ModalView {
  const { content: c, route: r } = d;
  const headings: Record<Wizard['route']['step'], string> = {
    region: 'Region',
    aos: 'AOs',
    seasons: 'Seasons',
    scoring: 'Temperature ranges & points',
    administrators: 'Administrators',
    integrations: 'Integrations',
    review: 'Review',
    'ao-editor': 'AO details',
    'season-editor': 'Season details',
    'band-editor': 'Scoring band',
  };
  const blocks: Block[] = [headerBlock(headings[r.step])];
  if (d.error) {
    if (r.step === 'region' && d.regionConnection) blocks.push(modalErrorBlock(d.error));
    else blocks.push(sectionBlock('*Changes were not saved:*'), ...plainTextSections(d.error));
    if (d.mode === 'standalone')
      blocks.push(actionBlock(btn('Review current settings', 'refresh_settings')));
  }
  if (d.mode === 'initial-setup' && steps.includes(r.step as (typeof steps)[number]))
    blocks.push(
      sectionBlock(
        `Step ${steps.indexOf(r.step as (typeof steps)[number]) + 1} of ${steps.length} · Changes remain private until you confirm.`,
      ),
    );
  blocks.push(...settingsEditorBlocks(d));
  const nested = ['ao-editor', 'season-editor', 'band-editor'].includes(r.step);
  if (
    r.step !== 'region' &&
    (d.mode === 'initial-setup' ||
      nested ||
      r.step === 'review' ||
      (r.step === 'scoring' && d.group === 'seasons'))
  )
    blocks.push(actionBlock(btn('Back', 'back')));
  const selected = c.seasons.find((s) => s.id === d.selectedSeasonId || s.id === r.id);
  const readOnly =
    d.mode === 'view-only' ||
    (d.scoringReadOnly && r.step === 'scoring') ||
    (r.step === 'season-editor' && selected?.locked);
  return singleListView({
    type: 'modal' as const,
    callback_id: 'yeti_setup_submit',
    private_metadata: JSON.stringify({ id: d._id, version: d.version }),
    notify_on_close: true,
    title: plainText(d.mode === 'initial-setup' ? 'Yeti configuration' : 'Yeti settings'),
    ...(!readOnly
      ? {
          submit: plainText(
            r.step === 'scoring' && d.mode === 'standalone' && selected?.version
              ? 'Preview changes'
              : r.step === 'review'
                ? d.mode === 'standalone'
                  ? 'Save'
                  : 'Confirm configuration'
                : nested || (r.step === 'scoring' && d.group === 'seasons')
                  ? 'Done'
                  : 'Next',
          ),
        }
      : {}),
    close: plainText('Cancel'),
    blocks,
  });
}

export function configurationStatusView(d: ConfigurationDraft): ModalView {
  const saved = d.status === 'saved';
  return {
    type: 'modal',
    callback_id: 'yeti_setup_status',
    title: plainText('Yeti configuration'),
    close: plainText('Done'),
    blocks: plainTextSections(
      saved
        ? 'Configuration saved. Open the app Home tab to review your settings.'
        : d.error
          ? `Configuration was not saved. ${d.error}\nReopen Configure on the app Home tab to continue.`
          : 'Saving configuration… You can close this window. The app Home tab will reflect the result once saved.',
    ),
  };
}
