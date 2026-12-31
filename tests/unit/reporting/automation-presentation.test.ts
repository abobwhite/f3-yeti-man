import assert from 'node:assert/strict';
import test from 'node:test';
import { renderAutomation } from '../../../src/modules/reporting/automation-render.ts';
import {
  automationEligibility,
  automationSectionSchema,
} from '../../../src/modules/reporting/automation-rules.ts';
import {
  automationError,
  collectAutomationSettings,
} from '../../../src/modules/reporting/automation-runtime.ts';
import {
  reactivatedAutomationState,
  validateAutomation,
} from '../../../src/modules/reporting/automation-store.ts';
import {
  automationEditorView,
  automationListView,
  automationManageView,
  automationPreviewView,
  automationRunDescription,
  automationRunStatus,
  automationRunTime,
  automationSectionView,
} from '../../../src/modules/reporting/automation-views.ts';
import { reportDefinitions } from '../../../src/modules/reporting/competition.ts';
import { automatedReportFixture as fixture } from '../../fixtures/report-automations.ts';

test('scheduled composites reuse cold/points metrics, full AO totals, optional details, all AOs and actual PAX mentions with readable fallback', () => {
  const f = fixture();
  const message = renderAutomation(f.input, f.source, f.labels, {
    at: f.f.now,
    late: true,
    runId: crypto.randomUUID(),
  });
  assert.match(message.text, /@Other · 41 points :white_check_mark:/);
  assert.match(message.text, /Top 1 of 2 PAX/);
  assert.match(message.text, /AO total\*: 3 points/);
  assert.match(
    message.text,
    /@Toot · 2 entries at ≤32°F · 2 AO points · 2 total points · 1 qualifying day/,
  );
  assert.match(message.text, /Other AO · 40 points/);
  assert.match(message.text, /1 AO point · 41 total points/);
  assert.match(message.text, /11-23-2026 12:00 UTC/);
  assert.match(message.text, /earlier missed runs coalesced/);
  assert.doesNotMatch(message.text, /Scheduled/);
  assert.doesNotMatch(message.text, /UPAX|UOTHER|patch|generation|scoringPolicy|<@/i);
  const formatted = JSON.stringify(message.blocks);
  assert.match(formatted, /<@UPAX>/);
  assert.match(formatted, /<@UOTHER>/);
  assert.doesNotMatch(formatted, /&lt;@|@Toot|@Other/);
  assert.equal(message.blocks.filter((b) => b.type === 'actions').length, 1);
  assert.equal(f.source.context.generationId, 'fixed');
  assert.doesNotMatch(
    renderAutomation(
      f.input,
      f.source,
      new Map([
        ['UPAX', 'UPAX'],
        ['UOTHER', 'UOTHER'],
      ]),
    ).text,
    /UPAX|UOTHER/,
  );
  assert.throws(
    () =>
      renderAutomation(
        { ...f.input, sections: [{ ...f.input.sections[0], aoId: crypto.randomUUID() }] },
        f.source,
        f.labels,
      ),
    /AO_UNKNOWN/,
  );
  assert.throws(
    () => renderAutomation({ ...f.input, name: 'X'.repeat(40000) }, f.source, f.labels),
    /TOO_LARGE/,
  );
  assert.deepEqual(
    automationSectionSchema.shape.type.options.slice().sort(),
    Object.entries(reportDefinitions)
      .filter(([, d]) => d.schedulable)
      .map(([k]) => k)
      .sort(),
  );
});

test('scheduled mentions work without display-name lookup, reject injected identities and bound formatted payload size', () => {
  const f = fixture();
  const empty = renderAutomation(f.input, { ...f.source, facts: [] }, new Map());
  assert.match(empty.text, /No scores yet/);
  assert.match(JSON.stringify(empty.blocks), /No scores yet/);
  assert.doesNotMatch(JSON.stringify(empty.blocks), /<@/);
  const missing = renderAutomation(f.input, f.source, new Map());
  assert.match(JSON.stringify(missing.blocks), /<@UPAX>/);
  assert.match(JSON.stringify(missing.blocks), /<@UOTHER>/);
  assert.doesNotMatch(missing.text, /UPAX|UOTHER/);
  const forged = {
    ...f.source,
    facts: f.source.facts.map((fact) => ({ ...fact, userIds: ['UPAX><!channel>'] })),
  };
  const safe = renderAutomation(f.input, forged, new Map());
  assert.doesNotMatch(JSON.stringify(safe.blocks), /<!channel>|<@|UPAX/);
  const huge = {
    ...f.source,
    facts: f.source.facts.map((fact) => ({ ...fact, userIds: ['U' + 'A'.repeat(40000)] })),
  };
  assert.throws(
    () => renderAutomation({ ...f.input, sections: [f.input.sections[0]] }, huge, new Map()),
    /REPORT_TOO_LARGE/,
  );
});

test('explicit future/custom season selection is stable and foreign scope, timezone and ended activation fail closed', () => {
  const f = fixture();
  const future = { ...f.season, startDate: '2027-01-01', endDate: '2027-04-01' };
  assert.equal(
    validateAutomation(f.input, f.f.config, [future], f.f.now).season.seasonId,
    f.season.seasonId,
  );
  assert.throws(
    () => validateAutomation(f.input, f.f.config, [f.season], new Date('2027-03-01Z')),
    /SEASON_ENDED/,
  );
  assert.doesNotThrow(() =>
    validateAutomation(
      { ...f.input, state: 'paused' },
      f.f.config,
      [f.season],
      new Date('2027-03-01Z'),
    ),
  );
  assert.throws(
    () =>
      validateAutomation(
        { ...f.input, seasonId: crypto.randomUUID() },
        f.f.config,
        [f.season],
        f.f.now,
      ),
    /SEASON_OR_TIMEZONE/,
  );
  assert.throws(
    () =>
      validateAutomation(
        { ...f.input, timezone: 'America/Chicago' },
        f.f.config,
        [f.season],
        f.f.now,
      ),
    /SEASON_OR_TIMEZONE/,
  );
  assert.throws(
    () =>
      validateAutomation(
        { ...f.input, sections: [{ ...f.input.sections[0], aoId: crypto.randomUUID() }] },
        f.f.config,
        [f.season],
        f.f.now,
      ),
    /AO_UNKNOWN/,
  );
});
test('admin layouts remain complete and use footer navigation with immutable preview context', () => {
  const f = fixture();
  const catalog = { config: f.f.config, seasons: [f.season] };
  const editor = automationEditorView(f.draft, catalog, 'Review settings.');
  assert.equal(editor.close?.text, 'Back');
  assert.equal(editor.submit?.text, 'Save report');
  assert.equal(editor.blocks.filter((b) => b.type === 'input').length, 7);
  const seasonInput = editor.blocks.find((b) => b.type === 'input' && b.block_id === 'season');
  assert.equal(
    seasonInput?.type === 'input' &&
      'initial_option' in seasonInput.element &&
      seasonInput.element.initial_option?.text.text,
    f.season.label,
  );
  const daily = automationEditorView(
    { ...f.draft, input: { ...f.input, frequency: 'daily' } },
    catalog,
  );
  assert.equal(
    daily.blocks.some((b) => b.type === 'input' && b.block_id === 'weekday'),
    false,
  );
  const day = editor.blocks.find((b) => b.type === 'input' && b.block_id === 'weekday');
  assert.equal(day?.type === 'input' && day.label.text, 'Day');
  const frequency = editor.blocks.find((b) => b.type === 'input' && b.block_id === 'frequency');
  assert.equal(frequency?.type === 'input' && frequency.dispatch_action, true);
  const removes = editor.blocks
    .flatMap((b) => (b.type === 'actions' ? b.elements : []))
    .filter((e) => e.type === 'button' && e.action_id === 'yeti_automation_remove');
  assert.ok(removes.length > 0);
  assert.ok(removes.every((e) => 'style' in e && e.style === 'danger'));
  assert.doesNotMatch(
    JSON.stringify(editor),
    /Preview before saving|Save closes|Back discards|daylight-saving/,
  );
  const section = automationSectionView(f.draft, 0, 'VROOT', f.f.config);
  assert.equal(section.close?.text, 'Back');
  assert.equal(section.submit?.text, 'Use section');
  assert.doesNotMatch(JSON.stringify(section), /personal-results|regional patch/i);
  const preview = automationPreviewView(
    f.draft,
    renderAutomation(f.input, f.source, f.labels),
    'Next run',
  );
  assert.equal(preview.close?.text, 'Back');
  const start = preview.blocks.findIndex((b) => b.type === 'divider');
  const end = preview.blocks.findLastIndex((b) => b.type === 'divider');
  assert.ok(start >= 0 && end > start);
  assert.deepEqual(
    preview.blocks.slice(start + 1, end),
    renderAutomation(f.input, f.source, f.labels).blocks,
  );
  const list = automationListView(
    Array.from({ length: 40 }, () => f.row),
    [f.season],
    f.f.now,
  );
  assert.ok(list.blocks.length <= 100);
  assert.doesNotMatch(JSON.stringify(list), /Previous|Next page/);
  assert.match(
    JSON.stringify(automationManageView({ ...f.row, input: { ...f.input, state: 'paused' } }, [])),
    /Resume/,
  );
  assert.doesNotMatch(
    JSON.stringify(
      automationManageView({ ...f.row, input: { ...f.input, state: 'archived' } }, []),
    ),
    /yeti_automation_pause|yeti_automation_edit/,
  );
});
test('form collection preserves untouched values and incomplete edits, clears optional inputs and rejects forged enums', () => {
  const f = fixture();
  const collected = collectAutomationSettings(
    f.input,
    {
      name: { value: { value: '' } },
      channel: { value: { selected_conversation: null } },
      weekday: { value: { selected_option: null } },
      time: { value: { value: 'bad time' } },
    },
    'UTC',
  );
  assert.equal(collected.name, '');
  assert.equal(collected.localTime, 'bad time');
  assert.equal(collected.channelId, undefined);
  assert.equal(collected.weekday, undefined);
  assert.equal(collected.seasonId, f.input.seasonId);
  assert.throws(() =>
    collectAutomationSettings(
      f.input,
      { frequency: { value: { selected_option: { value: 'hourly' } } } },
      'UTC',
    ),
  );
  for (const code of [
    'AUTOMATION_VERSION_CONFLICT',
    'AUTOMATION_SEASON_ENDED',
    'REPORT_AO_UNKNOWN',
    'SCORING_UPDATE_IN_PROGRESS',
    'REPORT_TOO_LARGE',
    'NOT_FOUND_OR_FORBIDDEN',
    'UNKNOWN',
  ])
    assert.ok(automationError(new Error(code)).length > 20);
  for (const code of [
    'AUTOMATION_SENT',
    'AUTOMATION_PAUSED',
    'AUTOMATION_CHANGED',
    'AUTOMATION_SUPERSEDED',
    'AUTOMATION_SEASON_ENDED',
    'AUTOMATION_POST_UNKNOWN',
    'REMOTE_LEASE_EXPIRED',
    'RETRY_EXHAUSTED',
    'OTHER',
  ])
    assert.ok(automationRunDescription(code).length > 10);
});
test('eligibility separates pauses, revisions, coalescing and revised season cutoffs', () => {
  const f = fixture();
  const def = { ...f.row, notBefore: new Date('2026-11-01Z') };
  const run = {
    version: 1,
    scheduledAt: new Date('2026-11-23T08:00Z'),
    occurrence: '2026-11-23T08:00',
  };
  assert.equal(automationEligibility(def, run, f.season, f.f.now), undefined);
  assert.equal(
    automationEligibility(
      def,
      { ...run, scheduledAt: new Date('2026-11-24T08:00Z') },
      f.season,
      f.f.now,
    ),
    'AUTOMATION_NOT_DUE',
  );
  assert.equal(
    automationEligibility(
      { ...def, input: { ...def.input, state: 'paused' } },
      run,
      f.season,
      f.f.now,
    ),
    'AUTOMATION_PAUSED',
  );
  assert.equal(
    automationEligibility({ ...def, version: 2 }, run, f.season, f.f.now),
    'AUTOMATION_CHANGED',
  );
  assert.equal(
    automationEligibility({ ...def, lastDueAt: new Date('2026-11-24Z') }, run, f.season, f.f.now),
    'AUTOMATION_SUPERSEDED',
  );
  assert.equal(
    automationEligibility(def, run, f.season, new Date('2027-03-01Z')),
    'AUTOMATION_SEASON_ENDED',
  );
  assert.equal(
    automationEligibility(def, run, { ...f.season, startDate: '2026-11-24' }, f.f.now),
    'AUTOMATION_SEASON_NOT_STARTED',
  );
  assert.equal(
    automationEligibility(
      def,
      run,
      { ...f.season, startDate: '2026-11-24' },
      new Date('2026-11-25Z'),
    ),
    'AUTOMATION_OUTSIDE_REVISED_SEASON',
  );
});
test('history explains intended versus resolved DST time and distinguishes skipped, unknown and in-progress runs', () => {
  const f = fixture();
  const run = {
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: f.f.config.regionId,
    automationId: f.row._id,
    version: 1,
    occurrence: '2026-03-08T02:30',
    scheduledAt: new Date('2026-03-08T08:00Z'),
    operationKey: 'test',
    createdAt: f.f.now,
    input: { ...f.input, timezone: 'America/Chicago' },
    late: false,
    status: 'skipped' as const,
  };
  assert.equal(
    automationRunTime(run),
    '03-08-2026 @ 02:30 America/Chicago → 03-08-2026 @ 03:00 America/Chicago',
  );
  assert.equal(automationRunStatus(run, 'failed'), 'skipped');
  assert.equal(automationRunStatus(run, 'uncertain'), 'unknown');
  assert.equal(automationRunStatus(run, 'leased'), 'preparing');
  assert.equal(automationRunStatus(run, 'succeeded'), 'sent');
  assert.equal(automationRunStatus({ ...run, status: 'deferred' }, 'pending'), 'deferred');
});

test('archived reports are opt-in, status colors have text labels and archive requires confirmation', () => {
  const f = fixture();
  const archived = {
    ...f.row,
    input: { ...f.input, name: 'Old schedule', state: 'archived' as const },
  };
  const paused = {
    ...f.row,
    input: { ...f.input, name: 'Paused schedule', state: 'paused' as const },
  };
  const rows = [f.row, paused, archived];
  const visible = automationListView(rows, [f.season], f.f.now);
  assert.doesNotMatch(JSON.stringify(visible), /Old schedule/);
  assert.match(JSON.stringify(visible), /🟢 Enabled/);
  assert.match(JSON.stringify(visible), /🟡 Paused/);
  assert.match(JSON.stringify(visible), /Show archived/);
  const all = automationListView(rows, [f.season], f.f.now, true);
  assert.match(JSON.stringify(all), /Old schedule/);
  assert.match(JSON.stringify(all), /⚪ Archived/);
  assert.match(JSON.stringify(all), /Hide archived/);
  const manage = automationManageView(f.row, []);
  const archive = manage.blocks
    .flatMap((b) => (b.type === 'actions' ? b.elements : []))
    .find((e) => e.type === 'button' && e.action_id === 'yeti_automation_archive');
  assert.ok(archive && 'confirm' in archive && archive.confirm);
  assert.equal(archive.confirm.confirm.text, 'Archive');
  assert.equal(archive.confirm.deny.text, 'Cancel');
  assert.match(JSON.stringify(automationManageView(archived, [])), /Unarchive/);
  assert.match(
    JSON.stringify(automationManageView(paused, [])),
    new RegExp(`${f.row._id}:${f.row.version}`),
  );
});

test('reactivation requires the matching state and unarchive never enables posts', () => {
  assert.equal(reactivatedAutomationState('paused', 'resume'), 'enabled');
  assert.equal(reactivatedAutomationState('archived', 'unarchive'), 'paused');
  for (const state of ['enabled', 'paused', 'archived'] as const) {
    if (state !== 'paused')
      assert.throws(() => reactivatedAutomationState(state, 'resume'), /CONFLICT/);
    if (state !== 'archived')
      assert.throws(() => reactivatedAutomationState(state, 'unarchive'), /CONFLICT/);
  }
});

test('scheduled leaderboards use the selected season’s completion threshold', () => {
  const f = fixture();
  const source = (completionThreshold: number) => ({
    ...f.source,
    context: {
      ...f.source.context,
      season: { ...f.source.context.season, completionThreshold },
    },
  });
  assert.doesNotMatch(renderAutomation(f.input, source(42), f.labels).text, /white_check_mark/);
  assert.match(
    renderAutomation(f.input, source(41), f.labels).text,
    /41 points :white_check_mark:/,
  );
});
