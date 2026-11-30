import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultScoringBands } from '../../../src/modules/entry-ledger/scoring.ts';
import {
  applyWizardAction,
  initialWizard,
} from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import { configurationDraftSchema } from '../../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import {
  configurationStatusView,
  wizardView,
} from '../../../src/modules/workspace-foundation/configuration-wizard/views.ts';
import { setupHome } from '../../../src/modules/workspace-foundation/setup-home.ts';
import type { FormLayout } from '../../../src/shared/slack-form-blocks.ts';

const initial = () =>
  configurationDraftSchema.parse({
    ...initialWizard(
      { configuration: undefined, seasons: [], scoringReadOnly: false },
      {
        regionName: '',
        timezone: 'America/Chicago',
        aos: [],
        scoringBands: [...defaultScoringBands],
        automaticBackblastRepliesEnabled: false,
      },
    ),
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: crypto.randomUUID(),
    actorUserId: 'UADMIN',
    version: 1,
    status: 'editing',
    expiresAt: new Date(Date.now() + 3600000),
  });
test('wizard uses readable timezone defaults, real pickers and every requested label; action IDs remain stable', () => {
  let d = initial();
  let view = wizardView(d);
  const body = JSON.stringify(view);
  assert.match(body, /The Kingdom/);
  assert.match(body, /Central Time \(Chicago\)/);
  assert.match(body, /America\/Chicago/);
  assert.equal(body.includes('IANA timezone'), false);
  assert.equal(view.submit?.text, 'Next');
  d = { ...d, ...applyWizardAction({ ...d, route: { step: 'aos', page: 0 } }, 'add_ao') };
  view = wizardView(d);
  assert.match(JSON.stringify(view), /channels_select/);
  assert.match(JSON.stringify(view), /AO name/);
  d = { ...d, ...applyWizardAction(d, 'add_workout') };
  view = wizardView(d);
  assert.match(JSON.stringify(view), /Monday/);
  assert.match(JSON.stringify(view), /05:30/);
  assert.match(JSON.stringify(view), /Remove workout/);
  d.route = { step: 'season-editor', id: d.content.seasons[0].id, page: 0 };
  view = wizardView(d);
  assert.equal(JSON.stringify(view).match(/"type":"datepicker"/g)?.length, 2);
  assert.equal(JSON.stringify(view).includes('selector |'), false);
  d.route = { step: 'integrations', page: 0 };
  view = wizardView(d);
  assert.match(JSON.stringify(view), /F3 Nation app user/);
  assert.match(JSON.stringify(view), /users_select/);
  assert.match(JSON.stringify(view), /Turn On/);
  d = { ...d, ...applyWizardAction(d, 'toggle_replies') };
  assert.match(JSON.stringify(wizardView(d)), /Turn Off/);
});
test('scoring has three inputs per row, explicit mobile/older-client fallback and safe read-only rendering', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 0 };
  let view = wizardView(d);
  const layouts = view.blocks.filter((b) => b.type === 'layout') as FormLayout[];
  assert.equal(layouts.length, 4);
  for (const layout of layouts) {
    assert.equal(layout.rows.length, 1);
    assert.equal(layout.rows[0].items.length, 3);
    assert.ok(layout.rows[0].items.every((i) => i.width === 'narrow'));
    assert.deepEqual(
      layout.rows[0].items.map((i) => (i.block as { label: { text: string } }).label.text),
      ['Min °F', 'Max °F', 'Points'],
    );
    assert.match(JSON.stringify(layout.fallback), /wizard_edit_band/);
  }
  const controls = view.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
  assert.equal(controls.filter((b) => b.action_id === 'wizard_remove_band').length, 4);
  assert.equal(controls.filter((b) => b.action_id === 'wizard_add_band').length, 1);
  assert.equal(JSON.stringify(view).includes('Band 1'), false);
  assert.equal(JSON.stringify(view).includes('Add scoring band'), false);
  for (const b of controls.filter(
    (b) => b.action_id === 'wizard_remove_band' || b.action_id === 'wizard_add_band',
  ))
    assert.ok('accessibility_label' in b);
  d.scoringReadOnly = true;
  view = wizardView(d);
  assert.equal(JSON.stringify(view).includes('number_input'), false);
  assert.equal(JSON.stringify(view).includes('wizard_add_band'), false);
  assert.match(JSON.stringify(view), /read-only/);
  d.status = 'saved';
  assert.match(JSON.stringify(configurationStatusView(d)), /Configuration saved/);
});
test('large AO, workout and scoring lists page within Slack limits, with stable metadata binding', () => {
  const d = initial();
  d.route = { step: 'aos', page: 0 };
  d.content.aos = Array.from({ length: 100 }, (_, i) => ({
    id: crypto.randomUUID(),
    name: `AO ${i}`,
    channelId: `C${i}`,
    active: true,
    persisted: true,
    workouts: [],
  }));
  const view = wizardView(d);
  assert.ok(view.blocks.length < 25);
  assert.match(JSON.stringify(view), /Next page/);
  assert.deepEqual(JSON.parse(view.private_metadata ?? ''), { id: d._id, version: 1 });
  d.route = { step: 'ao-editor', id: d.content.aos[0].id, page: 0 };
  d.content.aos[0].workouts = Array.from({ length: 96 }, (_, i) => ({
    id: crypto.randomUUID(),
    day: 'mon',
    time: `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
  }));
  assert.ok(wizardView(d).blocks.length < 20);
});

test('scoring add appends a required inline row, preserves proposals and navigates to its page', () => {
  let d = initial();
  d.route = { step: 'scoring', page: 0 };
  const original = structuredClone(d.content.bands);
  d = { ...d, ...applyWizardAction(d, 'add_band') };
  assert.equal(d.route.step, 'scoring');
  assert.equal(d.route.page, 1);
  assert.deepEqual(d.content.bands.slice(0, -1), original);
  const added = d.content.bands.at(-1);
  assert.ok(added);
  assert.deepEqual([added.minF, added.maxF, added.points], ['', '', '']);
  const view = wizardView(d);
  const layout = view.blocks.find(
    (b) => b.type === 'layout' && JSON.stringify(b).includes(added.id),
  ) as FormLayout;
  assert.equal(layout.rows[0].items.length, 3);
  for (const i of layout.rows[0].items) {
    assert.equal('optional' in i.block && i.block.optional, false);
    assert.equal(JSON.stringify(i.block).includes('initial_value'), false);
  }
  d = { ...d, ...applyWizardAction(d, 'remove_band', added.id) };
  assert.deepEqual(d.content.bands, original);
  d.content.bands = [];
  assert.match(JSON.stringify(wizardView(d)), /wizard_add_band/);
});

test('list add buttons follow the items on their own row and every remove button uses danger styling', () => {
  let d = initial();
  d = { ...d, ...applyWizardAction({ ...d, route: { step: 'aos', page: 0 } }, 'add_ao') };
  d = { ...d, ...applyWizardAction(d, 'add_workout') };
  const aoId = d.content.aos[0].id;
  for (const [route, addId, removeId, addLabel] of [
    [{ step: 'aos', page: 0 }, 'wizard_add_ao', 'wizard_remove_ao', 'Add AO'],
    [
      { step: 'ao-editor', page: 0, id: aoId },
      'wizard_add_workout',
      'wizard_remove_workout',
      'Add workout',
    ],
    [{ step: 'seasons', page: 0 }, 'wizard_add_season', 'wizard_remove_season', 'Add season'],
    [{ step: 'scoring', page: 0 }, 'wizard_add_band', 'wizard_remove_band', 'Add Range'],
  ] as const) {
    const blocks = wizardView({ ...d, route }).blocks;
    const addIndex = blocks.findIndex(
      (b) =>
        b.type === 'actions' && b.elements.some((e) => 'action_id' in e && e.action_id === addId),
    );
    assert.ok(addIndex >= 0, addId);
    const addBlock = blocks[addIndex];
    assert.equal(addBlock.type, 'actions');
    if (addBlock.type !== 'actions') throw new Error('Expected add action');
    assert.equal(addBlock.elements.length, 1);
    assert.equal(JSON.stringify(addBlock.elements[0]).includes(addLabel), true);
    const removes = blocks.flatMap((b, i) =>
      b.type === 'actions'
        ? b.elements
            .filter((e) => 'action_id' in e && e.action_id === removeId)
            .map((e) => ({ e, i }))
        : [],
    );
    assert.ok(removes.length > 0, removeId);
    for (const { e, i } of removes) {
      assert.ok(i < addIndex, `${addId} must follow all removals`);
      assert.ok('style' in e && e.style === 'danger');
      if (removeId === 'wizard_remove_band')
        assert.ok('text' in e && e.text.text === 'Remove Range');
    }
  }
  d.route = { step: 'aos', page: 0 };
  d.content.aos[0].active = false;
  const inactive = JSON.stringify(wizardView(d));
  assert.match(inactive, /Restore AO/);
  assert.equal(inactive.includes('danger'), false);
});

test('review pagination can render all three pages without duplicate Slack action IDs', () => {
  let d = initial();
  d.route = { step: 'review', page: 0 };
  // Exactly twelve review details: one season plus eleven scoring ranges.
  d.content.bands = Array.from({ length: 11 }, (_, i) => ({
    id: crypto.randomUUID(),
    minF: String(i),
    maxF: String(i),
    points: '0',
  }));
  const original = structuredClone(d.content);
  for (const page of [0, 1, 2, 1, 0]) {
    const view = wizardView(d);
    const controls = view.blocks.filter((b) => b.type === 'actions');
    for (const block of controls) {
      const ids = block.elements.flatMap((e) =>
        'action_id' in e && e.action_id ? [e.action_id] : [],
      );
      assert.equal(
        new Set(ids).size,
        ids.length,
        'Slack requires unique action IDs within each block',
      );
    }
    if (d.route.page !== page) {
      const button = controls
        .flatMap((b) => b.elements)
        .find((e) => 'value' in e && e.value === String(page));
      assert.ok(button && 'action_id' in button && button.action_id && 'value' in button);
      d = { ...d, ...applyWizardAction(d, button.action_id.slice('wizard_'.length), button.value) };
    }
    assert.equal(d.route.page, page);
    assert.deepEqual(d.content, original);
    assert.equal(wizardView(d).submit?.text, 'Confirm configuration');
  }
});

test('long invitation notices retain every channel on Home and the wizard without oversized blocks or interpreted mentions', () => {
  const d = initial();
  const notice =
    Array.from({ length: 100 }, (_, i) => `#channel-${i}-${'x'.repeat(65)} (C${i})`).join('\n') +
    '\n<@UEVERYONE>';
  d.error = notice;
  const status = configurationStatusView(d);
  assert.ok(
    status.blocks.every(
      (b) => b.type === 'section' && b.text.type === 'plain_text' && b.text.text.length <= 2500,
    ),
  );
  assert.match(JSON.stringify(status), /channel-99/);
  for (const blocks of [
    wizardView(d).blocks,
    setupHome({ ready: false, missingSettings: [] }, true, notice).blocks,
  ]) {
    const text = blocks.flatMap((b) =>
      b.type === 'section' && b.text.type === 'plain_text' ? [b.text.text] : [],
    );
    assert.ok(text.length > 1);
    assert.ok(text.every((part) => part.length <= 2500));
    assert.equal(text.join(''), notice);
  }
});

test('AO schedule time picker exposes exact saved minutes in the region timezone', () => {
  let d = initial();
  d = { ...d, ...applyWizardAction({ ...d, route: { step: 'aos', page: 0 } }, 'add_ao') };
  d = { ...d, ...applyWizardAction(d, 'add_workout') };
  d.content.aos[0].workouts[0].time = '05:31';
  const picker = wizardView(d)
    .blocks.flatMap((b) => (b.type === 'actions' ? b.elements : []))
    .find((e) => e.type === 'timepicker');
  assert.ok(picker && picker.type === 'timepicker');
  assert.equal(picker.initial_time, '05:31');
  assert.equal(picker.timezone, 'America/Chicago');
});
