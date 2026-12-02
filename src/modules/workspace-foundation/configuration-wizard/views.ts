import type { Block, InputBlock, ModalView } from '@slack/types';
import {
  actionBlock,
  button,
  headerBlock,
  inputBlock,
  plainText,
  plainTextSections,
  sectionBlock,
} from '../../../shared/slack-blocks.ts';
import {
  escapeSlackText,
  formActions,
  formDate,
  formNumber,
  formRows,
  formText,
  selectMenu,
} from '../../../shared/slack-form-blocks.ts';
import { days, pageSize, quarterHours, steps, timezones, type Wizard } from './model.ts';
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
function paging(blocks: Block[], count: number, page: number) {
  if (count <= pageSize) return;
  const total = Math.ceil(count / pageSize);
  blocks.push(
    sectionBlock(`Page ${page + 1} of ${total}`),
    actionBlock(
      ...[
        ...(page > 0 ? [btn('Previous page', 'page_previous', String(page - 1))] : []),
        ...(page < total - 1 ? [btn('Next page', 'page_next', String(page + 1))] : []),
      ],
    ),
  );
}
export function wizardView(d: ConfigurationDraft): ModalView {
  const { content: c, route: r } = d;
  const blocks: Block[] = [];
  const metadata = JSON.stringify({ id: d._id, version: d.version });
  const headings: Record<Wizard['route']['step'], string> = {
    region: 'Region',
    aos: 'AOs',
    seasons: 'Seasons',
    scoring: 'Scoring',
    integrations: 'Integrations',
    review: 'Review',
    'ao-editor': 'AO details',
    'season-editor': 'Season details',
    'band-editor': 'Scoring band',
  };
  blocks.push(headerBlock(headings[r.step]));
  if (d.error)
    blocks.push(sectionBlock('*Changes were not saved:*'), ...plainTextSections(d.error));
  if (steps.includes(r.step as (typeof steps)[number]))
    blocks.push(
      sectionBlock(
        `Step ${steps.indexOf(r.step as (typeof steps)[number]) + 1} of ${steps.length} · Changes remain private until you confirm.`,
      ),
    );
  if (r.step === 'region') {
    const choices = [...timezones];
    if (!choices.some((t) => t.value === c.timezone)) {
      let label = 'Previously configured timezone';
      try {
        label =
          new Intl.DateTimeFormat('en-US', { timeZone: c.timezone, timeZoneName: 'long' })
            .formatToParts(new Date())
            .find((p) => p.type === 'timeZoneName')?.value ?? label;
      } catch {}
      choices.push({ value: c.timezone, label: `${label} (saved)` });
    }
    blocks.push(
      ...(d.f3DirectoryEnabled
        ? [
            inputBlock('f3_region', 'F3 Nation region', {
              type: 'external_select' as const,
              action_id: 'wizard_field_region',
              min_query_length: 2,
              placeholder: plainText('Search F3 Nation regions'),
              ...(c.f3NationRegionId
                ? {
                    initial_option: {
                      text: plainText(`${c.regionName.slice(0, 50)} (#${c.f3NationRegionId})`),
                      value: String(c.f3NationRegionId),
                    },
                  }
                : {}),
            }),
            sectionBlock(
              'AOs and workout schedules come from F3 Nation. Confirm the competition timezone below.',
            ),
          ]
        : [formText('region_name', 'Region name', c.regionName, 'The Kingdom')]),
      ...(d.scoringReadOnly
        ? [
            sectionBlock(
              `*Timezone*\n${text(choices.find((t) => t.value === c.timezone)?.label ?? c.timezone)}\nTimezone changes require a separate migration once entries exist.`,
            ),
          ]
        : [inputBlock('timezone', 'Timezone', selectMenu('value', choices, c.timezone))]),
    );
  }
  if (r.step === 'region' && d.f3DirectoryAvailable && !d.f3DirectoryEnabled)
    blocks.push(actionBlock(btn('Link F3 Nation region', 'link_f3')));
  if (r.step === 'aos') {
    blocks.push(
      sectionBlock(
        c.f3NationRegionId
          ? 'Map every active F3 Nation AO to a public workspace channel. Names and schedules are read from F3 Nation. AOs without weekly workouts use an explicit entry time. Existing local AOs stay in history; use Keep existing AO identity when linking one.'
          : 'Each AO has its own public channel and workout schedule. Removed AOs stay available to recorded history.',
      ),
    );
    const page = Math.min(r.page, Math.max(0, Math.ceil(c.aos.length / pageSize) - 1));
    for (const a of c.aos.slice(page * pageSize, (page + 1) * pageSize))
      blocks.push(
        sectionBlock(
          `*${text(a.name || 'New AO')}*${a.active ? '' : ' · Inactive'}\n${a.channelId ? `<#${a.channelId}>` : 'Choose a channel'} · ${a.workouts.length} workouts`,
        ),
        actionBlock(
          btn('Edit AO', 'edit_ao', a.id),
          ...(!c.f3NationRegionId
            ? [
                a.active
                  ? removeBtn('Remove AO', 'remove_ao', a.id)
                  : btn('Restore AO', 'restore_ao', a.id),
              ]
            : []),
        ),
      );
    paging(blocks, c.aos.length, page);
    if (!c.f3NationRegionId) blocks.push(actionBlock(btn('Add AO', 'add_ao')));
  }
  if (r.step === 'ao-editor') {
    const a = find(c.aos, r.id);
    blocks.push(
      ...(c.f3NationRegionId
        ? [
            sectionBlock(
              `*${text(a.name)}* · ${a.f3NationAoId ? `F3 Nation AO #${a.f3NationAoId}` : 'Retained local AO'}`,
            ),
          ]
        : [formText('ao_name', 'AO name', a.name, 'The Forge')]),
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
      ...(c.f3NationRegionId
        ? [
            sectionBlock(
              a.workouts.length
                ? a.workouts.map((w) => `${text(w.day)} ${text(w.time)}`).join(' · ')
                : 'No recurring workout schedule in F3 Nation. Enter a time when collecting an entry.',
            ),
          ]
        : [sectionBlock('*Day of week* · *Start time*')]),
    );
    const page = Math.min(r.page, Math.max(0, Math.ceil(a.workouts.length / pageSize) - 1));
    if (a.f3NationAoId && !a.persisted) {
      const legacy = c.aos.filter((o) => o.persisted && !o.f3NationAoId && !o.active);
      if (legacy.length)
        blocks.push({
          ...inputBlock(
            'ao_legacy',
            'Keep existing AO identity (optional)',
            selectMenu(
              'value',
              legacy.map((o) => ({ value: o.id, label: o.name.slice(0, 70) })),
            ),
          ),
          optional: true,
        } as InputBlock);
    }
    for (const w of (c.f3NationRegionId ? [] : a.workouts).slice(
      page * pageSize,
      (page + 1) * pageSize,
    )) {
      blocks.push({
        ...formActions(
          selectMenu(
            'wizard_field_day',
            days.map(([value, label]) => ({ value, label })),
            w.day,
          ),
          {
            type: 'timepicker',
            action_id: 'wizard_field_time',
            initial_time: w.time,
            timezone: c.timezone,
            placeholder: plainText('Choose or type a start time'),
          },
          removeBtn('Remove workout', 'remove_workout', w.id),
        ),
        block_id: `workout:${w.id}`,
      });
    }
    if (!c.f3NationRegionId) {
      paging(blocks, a.workouts.length, page);
      blocks.push(actionBlock(btn('Add workout', 'add_workout')));
    }
  }
  if (r.step === 'seasons') {
    blocks.push(
      sectionBlock(
        'Seasons cannot overlap. Seasons with recorded entries or a lock cannot be removed.',
      ),
    );
    const page = Math.min(r.page, Math.max(0, Math.ceil(c.seasons.length / pageSize) - 1));
    for (const season of c.seasons.slice(page * pageSize, (page + 1) * pageSize))
      blocks.push(
        sectionBlock(
          `*${text(season.label || 'New season')}*${season.locked ? ' · Locked' : ''}\n${text(season.startDate || 'Choose start')} → ${text(season.endDate || 'Choose end')}`,
        ),
        actionBlock(
          btn('Edit season', 'edit_season', season.id),
          ...(!season.locked ? [removeBtn('Remove season', 'remove_season', season.id)] : []),
        ),
      );
    paging(blocks, c.seasons.length, page);
    blocks.push(actionBlock(btn('Add season', 'add_season')));
  }
  if (r.step === 'season-editor') {
    const s = find(c.seasons, r.id);
    if (s.locked)
      blocks.push(
        sectionBlock(
          `*${text(s.label)}*\n${s.startDate} → ${s.endDate}\nThis season is locked; its saved values are read-only.`,
        ),
      );
    else
      blocks.push(
        formText('season_label', 'Season label', s.label, 'Winter 2026–2027'),
        formDate('season_start', 'Start date', s.startDate),
        formDate('season_end', 'End date', s.endDate),
      );
  }
  if (r.step === 'scoring') {
    if (d.scoringReadOnly)
      blocks.push(
        sectionBlock(
          'Scoring is read-only because entries exist. Reviewed scoring changes and recalculation will be available in a later update.',
        ),
      );
    else
      blocks.push(
        sectionBlock(
          'Ranges must cover every whole temperature from −40°F to 120°F exactly once. Points must be nonnegative whole numbers.',
        ),
      );
    const page = Math.min(r.page, Math.max(0, Math.ceil(c.bands.length / pageSize) - 1)),
      bands = c.bands.slice(page * pageSize, (page + 1) * pageSize);
    const rangeText = (b: (typeof bands)[number]) =>
      `${b.minF || '…'} to ${b.maxF || '…'}°F · ${b.points || '…'} points`;
    if (d.scoringReadOnly) blocks.push(sectionBlock(bands.map(rangeText).join('\n')));
    else {
      for (const b of bands) {
        const fallback = {
          ...sectionBlock(rangeText(b)),
          accessory: btn('Edit range', 'edit_band', b.id),
        };
        const remove = {
          ...removeBtn('Remove Range', 'remove_band', b.id),
          accessibility_label: 'Remove scoring range',
        };
        blocks.push(
          formRows(
            'Scoring range',
            [
              [
                formNumber(`band:${b.id}:minF`, 'Min °F', b.minF),
                formNumber(`band:${b.id}:maxF`, 'Max °F', b.maxF),
                formNumber(`band:${b.id}:points`, 'Points', b.points),
              ],
            ],
            [fallback],
          ),
          actionBlock(remove),
        );
      }
    }
    paging(blocks, c.bands.length, page);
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
      ...inputBlock('source_user', 'F3 Nation app user', {
        type: 'users_select',
        action_id: 'value',
        placeholder: plainText('Choose the F3 Nation app user'),
        ...(c.sourceUserId ? { initial_user: c.sourceUserId } : {}),
      }),
      optional: !c.replies,
      hint: plainText(
        'Choose the F3 Nation app/bot account. Required when automatic replies are On.',
      ),
    };
    blocks.push(source);
  }
  if (r.step === 'review') {
    blocks.push(
      sectionBlock(
        `*${text(c.regionName)}*\nTimezone: ${text(timezones.find((t) => t.value === c.timezone)?.label ?? c.timezone)}\n${c.aos.filter((a) => a.active).length} active AOs · ${c.seasons.length} seasons · ${c.bands.length} scoring bands\nAutomatic Backblast replies: ${c.replies ? 'On' : 'Off'}${c.sourceUserId ? `\nF3 Nation app user: <@${c.sourceUserId}>` : ''}`,
      ),
    );
    const details = [
      ...c.aos.map(
        (a) =>
          `*${text(a.name)}*${a.active ? '' : ' · Inactive'} · <#${a.channelId}>\n${a.workouts.map((w) => `${days.find((d) => d[0] === w.day)?.[1] ?? w.day} ${quarterHours.find((t) => t.value === w.time)?.label ?? w.time}`).join(', ')}`,
      ),
      ...c.seasons.map(
        (s) => `*${text(s.label)}*${s.locked ? ' · Locked' : ''}\n${s.startDate} → ${s.endDate}`,
      ),
      ...c.bands.map((b) => `${b.minF}°F to ${b.maxF}°F · ${b.points} points`),
    ].flatMap((detail) =>
      Array.from({ length: Math.ceil(detail.length / 2500) }, (_, i) =>
        detail.slice(i * 2500, (i + 1) * 2500),
      ),
    );
    const page = Math.min(r.page, Math.max(0, Math.ceil(details.length / pageSize) - 1));
    blocks.push(...details.slice(page * pageSize, (page + 1) * pageSize).map(sectionBlock));
    paging(blocks, details.length, page);
    blocks.push(
      sectionBlock(
        'Confirm saves all reviewed settings together and closes this window. The app Home tab shows the result; a failed save offers Continue draft. Cancel leaves current configuration unchanged. Use Back to revise settings.',
      ),
    );
  }
  if (r.step !== 'region') blocks.push(actionBlock(btn('Back', 'back')));
  const nested = ['ao-editor', 'season-editor', 'band-editor'].includes(r.step);
  return {
    type: 'modal',
    callback_id: 'yeti_setup_submit',
    private_metadata: metadata,
    notify_on_close: true,
    title: plainText('Yeti configuration'),
    submit: plainText(r.step === 'review' ? 'Confirm configuration' : nested ? 'Done' : 'Next'),
    close: plainText('Cancel'),
    blocks,
  };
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
