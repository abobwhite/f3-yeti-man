import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultScoringBands } from '../../../src/modules/entry-ledger/scoring.ts';
import { linkWizardRegion } from '../../../src/modules/workspace-foundation/configuration-wizard/f3-region.ts';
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

const emptyDraft = () =>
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
const initial = () => {
  const d = emptyDraft();
  return {
    ...d,
    ...linkWizardRegion(d, {
      id: 10,
      name: 'Official',
      aos: [{ id: 20, name: 'AO', suggestedChannelId: 'CAO', schedule: { mon: ['05:31'] } }],
    }),
  };
};
test('wizard uses readable timezone defaults, real pickers and every requested label; action IDs remain stable', () => {
  let d = initial();
  let view = wizardView(d);
  const body = JSON.stringify(view);
  assert.match(body, /Search F3 Nation App regions/);
  assert.match(body, /Central Time \(Chicago\)/);
  assert.match(body, /America\/Chicago/);
  assert.equal(body.includes('IANA timezone'), false);
  assert.equal(view.submit?.text, 'Next');
  d.route = { step: 'ao-editor', id: d.content.aos[0].id, page: 0 };
  view = wizardView(d);
  assert.match(JSON.stringify(view), /channels_select/);
  assert.match(JSON.stringify(view), /Workouts/);
  assert.match(JSON.stringify(view), /Monday/);
  assert.match(JSON.stringify(view), /05:31/);
  assert.doesNotMatch(
    JSON.stringify(view),
    /ao_name|timepicker|wizard_add_ao|wizard_add_workout|ao_legacy/,
  );
  d.route = { step: 'season-editor', id: d.content.seasons[0].id, page: 0 };
  view = wizardView(d);
  assert.equal(JSON.stringify(view).match(/"type":"datepicker"/g)?.length, 2);
  assert.equal(JSON.stringify(view).includes('selector |'), false);
  d.route = { step: 'integrations', page: 0 };
  view = wizardView(d);
  assert.match(JSON.stringify(view), /F3 Nation App user/);
  assert.match(JSON.stringify(view), /users_select/);
  assert.match(JSON.stringify(view), /Turn On/);
  d = { ...d, ...applyWizardAction(d, 'toggle_replies') };
  assert.match(JSON.stringify(wizardView(d)), /Turn Off/);
});
test('scoring uses native top-level inputs so Slack can warn before discarding edits', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 0 };
  const view = wizardView(d);
  const inputs = view.blocks.filter((b) => b.type === 'input');
  assert.equal(inputs.length, d.content.bands.length * 3);
  for (const [index, band] of d.content.bands.entries())
    assert.deepEqual(
      inputs.slice(index * 3, index * 3 + 3).map((b) => b.block_id),
      ['minF', 'maxF', 'points'].map((key) => `band:${band.id}:${key}`),
    );
});

test('scoring has three native inputs per range and safe read-only rendering', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 0 };
  let view = wizardView(d);
  const inputs = view.blocks.filter((b) => b.type === 'input');
  assert.equal(inputs.length, d.content.bands.length * 3);
  for (let i = 0; i < inputs.length; i += 3) {
    assert.deepEqual(
      inputs.slice(i, i + 3).map((b) => b.label.text),
      ['Min °F', 'Max °F', 'Points'],
    );
    assert.ok(inputs.slice(i, i + 3).every((b) => b.element.type === 'number_input'));
  }
  const controls = view.blocks.filter((b) => b.type === 'actions').flatMap((b) => b.elements);
  assert.equal(
    controls.filter((b) => b.action_id === 'wizard_remove_band').length,
    d.content.bands.length,
  );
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
test('all AOs remain in one list within Slack limits, with stable metadata binding', () => {
  const d = initial();
  d.route = { step: 'aos', page: 0 };
  d.content.aos = Array.from({ length: 100 }, (_, i) => ({
    id: crypto.randomUUID(),
    name: `${'&'.repeat(290)} AO ${i}`,
    channelId: `C${i}`,
    active: true,
    persisted: true,
    workouts: [],
  }));
  const view = wizardView(d);
  assert.ok(view.blocks.length <= 100);
  assert.doesNotMatch(JSON.stringify(view), /Next page|Previous page|Page \d/);
  for (const ao of d.content.aos) assert.ok(JSON.stringify(view).includes(ao.name));
  for (const block of view.blocks) {
    if ('text' in block && typeof block.text === 'object')
      assert.ok((block.text?.text.length ?? 0) <= 3000);
  }
  assert.match(JSON.stringify(view), /wizard_edit_ao/);
  assert.deepEqual(JSON.parse(view.private_metadata ?? ''), { id: d._id, version: 1 });
  d.route = { step: 'ao-editor', id: d.content.aos[0].id, page: 0 };
  d.content.aos[0].workouts = Array.from({ length: 96 }, (_, i) => ({
    id: crypto.randomUUID(),
    day: 'mon',
    time: `${String(Math.floor(i / 4)).padStart(2, '0')}:${String((i % 4) * 15).padStart(2, '0')}`,
  }));
  assert.ok(wizardView(d).blocks.length < 20);
});

test('scoring add appends required fields to the unified list and preserves proposals', () => {
  let d = initial();
  d.route = { step: 'scoring', page: 0 };
  const original = structuredClone(d.content.bands);
  d = { ...d, ...applyWizardAction(d, 'add_band') };
  assert.equal(d.route.step, 'scoring');
  assert.equal(d.route.page, 0);
  assert.deepEqual(d.content.bands.slice(0, -1), original);
  const added = d.content.bands.at(-1);
  assert.ok(added);
  assert.deepEqual([added.minF, added.maxF, added.points], ['', '', '']);
  const view = wizardView(d);
  const inputs = view.blocks.filter(
    (b) => b.type === 'input' && b.block_id?.startsWith(`band:${added.id}:`),
  );
  assert.equal(inputs.length, 3);
  for (const input of inputs) {
    assert.equal(input.optional ?? false, false);
    assert.equal(JSON.stringify(input).includes('initial_value'), false);
  }
  d = { ...d, ...applyWizardAction(d, 'remove_band', added.id) };
  assert.deepEqual(d.content.bands, original);
  d.content.bands = [];
  assert.match(JSON.stringify(wizardView(d)), /wizard_add_band/);
});

test('list add buttons follow the items on their own row and every remove button uses danger styling', () => {
  const d = initial();
  for (const [route, addId, removeId, addLabel] of [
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
  assert.doesNotMatch(inactive, /Restore AO|Remove AO|Add AO/);
  assert.equal(inactive.includes('danger'), false);
});

test('review renders all details without pagination or duplicate Slack action IDs', () => {
  const d = initial();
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
    d.route.page = page; // Old draft cursors do not hide current review details.
    assert.doesNotMatch(JSON.stringify(view), /Previous page|Next page|Page \d/);
    assert.match(JSON.stringify(view), /10°F to 10°F/);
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

test('six regional AOs each have an editor button in one list even with a stale page number', () => {
  const d = initial();
  d.route = { step: 'aos', page: 2 };
  d.content.aos = Array.from({ length: 6 }, (_, i) => ({
    ...d.content.aos[0],
    id: crypto.randomUUID(),
    name: `Workout AO ${i}`,
  }));
  const view = wizardView(d);
  const rows = view.blocks.filter((b) => 'accessory' in b && b.accessory?.type === 'button');
  assert.equal(rows.length, 6);
  assert.deepEqual(
    rows.map((b) =>
      'accessory' in b && b.accessory && 'value' in b.accessory ? b.accessory.value : undefined,
    ),
    d.content.aos.map((a) => a.id),
  );
  assert.doesNotMatch(JSON.stringify(view), /Next page|Previous page|Page \d/);
});

test('season, scoring and review lists include every item regardless of a legacy page number', () => {
  const d = initial();
  d.content.seasons = Array.from({ length: 7 }, (_, i) => ({
    ...d.content.seasons[0],
    id: crypto.randomUUID(),
    label: `Unified season ${i}`,
  }));
  d.content.bands = Array.from({ length: 10 }, (_, i) => ({
    id: crypto.randomUUID(),
    minF: String(i),
    maxF: String(i),
    points: '0',
  }));
  for (const step of ['seasons', 'scoring', 'review'] as const) {
    d.route = { step, page: 2 };
    const view = wizardView(d);
    assert.doesNotMatch(JSON.stringify(view), /Previous page|Next page|Page \d/);
    if (step === 'scoring') assert.equal(view.blocks.filter((b) => b.type === 'input').length, 30);
    else
      for (let i = 0; i < 7; i++)
        assert.match(JSON.stringify(view), new RegExp(`Unified season ${i}`));
  }
});

test('oversized unified settings forms cannot submit a partial review', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 0 };
  d.content.bands = Array.from({ length: 30 }, () => ({
    ...d.content.bands[0],
    id: crypto.randomUUID(),
  }));
  const view = wizardView(d);
  assert.equal(view.submit, undefined);
  assert.match(JSON.stringify(view), /complete list exceeds Slack/);
  assert.equal(view.callback_id, 'yeti_setup_submit');
  assert.equal(view.notify_on_close, true);
});

test('a complete read-only policy retains all 161 temperature ranges within Slack text limits', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 2 };
  d.scoringReadOnly = true;
  d.content.bands = Array.from({ length: 161 }, (_, i) => ({
    id: crypto.randomUUID(),
    minF: String(i - 40),
    maxF: String(i - 40),
    points: '9007199254740991',
  }));
  const view = wizardView(d);
  const sections = view.blocks.filter((b) => b.type === 'section');
  assert.ok(sections.every((b) => (b.text?.text.length ?? 0) <= 3000));
  assert.match(JSON.stringify(view), /120 to 120°F/);
  assert.doesNotMatch(JSON.stringify(view), /Next page|Previous page|number_input/);
});

test('temperature guidance distinguishes negative bounds from nonnegative point awards', () => {
  const d = initial();
  d.route = { step: 'scoring', page: 0 };
  const content = JSON.stringify(wizardView(d));
  assert.match(content, /Temperature bounds may be negative/);
  assert.match(content, /Points must be whole numbers of 0 or more/);
});
