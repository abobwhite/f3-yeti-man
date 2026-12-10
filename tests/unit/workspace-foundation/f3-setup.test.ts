import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultScoringBands } from '../../../src/modules/entry-ledger/scoring.ts';
import {
  type ReadyConfiguration,
  validateSetup,
} from '../../../src/modules/workspace-foundation/configuration.ts';
import { linkWizardRegion } from '../../../src/modules/workspace-foundation/configuration-wizard/f3-region.ts';
import {
  applyWizardAction,
  initialWizard,
  mergeWizardValues,
  wizardProposal,
} from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import { wizardView } from '../../../src/modules/workspace-foundation/configuration-wizard/views.ts';
import {
  configurationStorage,
  validateLinkedSetup,
} from '../../../src/modules/workspace-foundation/f3-nation/configuration.ts';

const catalog = {
  id: 10,
  name: 'Official Region',
  aos: [
    {
      id: 20,
      name: 'Official AO',
      schedule: { wed: ['06:15'], mon: ['05:30'] },
      suggestedChannelId: 'CAO',
    },
    { id: 21, name: 'Unscheduled AO', schedule: {}, suggestedChannelId: 'COTHER' },
  ],
};
const empty = () => ({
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
  f3DirectoryEnabled: true,
});

test('linked setup requires all AO channels but accepts officially unscheduled AOs and preserves canonical schedules', () => {
  assert.throws(() => applyWizardAction(empty(), 'next'), /F3_REGION_REQUIRED/);
  const linked = linkWizardRegion(empty(), catalog);
  const input = wizardProposal(linked).configuration;
  assert.equal(input.f3NationRegionId, 10);
  assert.deepEqual(
    input.aos.map((a) => a.f3NationAoId),
    [20, 21],
  );
  validateSetup(input);
  validateLinkedSetup(input, catalog);
  assert.throws(
    () => validateLinkedSetup({ ...input, aos: input.aos.slice(0, 1) }, catalog),
    /F3_AO_MAPPING_REQUIRED/,
  );
  assert.throws(
    () => validateLinkedSetup({ ...input, regionName: 'Forged' }, catalog),
    /F3_CATALOG_CHANGED/,
  );
  assert.throws(
    () => validateLinkedSetup({ ...input, f3NationRegionId: 11 }, catalog),
    /F3_REGION_MISMATCH/,
  );
  assert.throws(
    () => validateLinkedSetup({ ...input, aos: [...input.aos, input.aos[0]] }, catalog),
    /F3_AO_MAPPING_REQUIRED/,
  );
  assert.throws(
    () =>
      validateLinkedSetup(
        { ...input, aos: [...input.aos, { ...input.aos[0], f3NationAoId: 99 }] },
        catalog,
      ),
    /F3_AO_MAPPING_REQUIRED/,
  );
  assert.throws(
    () =>
      validateLinkedSetup(
        { ...input, aos: [{ ...input.aos[0], schedule: {} }, input.aos[1]] },
        catalog,
      ),
    /F3_CATALOG_CHANGED/,
  );
  for (const action of ['add_ao', 'remove_ao', 'restore_ao', 'add_workout', 'remove_workout'])
    assert.throws(() => applyWizardAction(linked, action), /F3_DIRECTORY_READ_ONLY/);
  const next = applyWizardAction(linked, 'next');
  assert.equal(applyWizardAction(next, 'next').route.step, 'seasons');
  const stored = configurationStorage(input as ReadyConfiguration);
  assert.equal('regionName' in stored, false);
  assert.equal('name' in stored.aos[0], false);
  assert.equal('schedule' in stored.aos[0], false);
});

test('linked views provide region search and readonly schedules, while input tampering cannot edit directory facts', () => {
  let linked = linkWizardRegion(empty(), catalog);
  const draft = {
    ...linked,
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: crypto.randomUUID(),
    actorUserId: 'UADMIN',
    version: 1,
    status: 'editing' as const,
    expiresAt: new Date(),
  };
  let json = JSON.stringify(wizardView(draft));
  assert.match(json, /external_select/);
  assert.doesNotMatch(json, /region_name/);
  linked = applyWizardAction(
    applyWizardAction(linked, 'next'),
    'edit_ao',
    linked.content.aos[0].id,
  );
  const merged = mergeWizardValues(linked, { ao_name: { value: { value: 'Injected name' } } });
  assert.equal(merged.content.aos[0].name, 'Official AO');
  json = JSON.stringify(wizardView({ ...draft, ...linked }));
  assert.doesNotMatch(json, /wizard_add_workout|timepicker|ao_name/);
  linked = applyWizardAction(
    applyWizardAction(linked, 'next'),
    'edit_ao',
    linked.content.aos[1].id,
  );
  assert.match(JSON.stringify(wizardView({ ...draft, ...linked })), /No recurring workout/);
});

test('refreshing a region drops excluded draft-only organizations while retaining saved history', () => {
  const draft = linkWizardRegion(empty(), catalog);
  draft.content.aos.push({
    id: crypto.randomUUID(),
    name: 'Generic channel',
    f3NationAoId: 99,
    channelId: 'CGENERIC',
    active: true,
    persisted: false,
    workouts: [],
  });
  draft.content.aos.push({
    id: crypto.randomUUID(),
    name: 'Historical AO',
    f3NationAoId: 98,
    channelId: 'CHISTORY',
    active: true,
    persisted: true,
    workouts: [],
  });
  const refreshed = linkWizardRegion(draft, catalog);
  assert.deepEqual(
    refreshed.content.aos.filter((a) => a.active).map((a) => a.f3NationAoId),
    [20, 21],
  );
  assert.equal(
    refreshed.content.aos.some((a) => a.f3NationAoId === 99),
    false,
  );
  assert.equal(refreshed.content.aos.find((a) => a.f3NationAoId === 98)?.active, false);
});

test('linked AO workouts display compact full weekdays in Monday-first order without changing source order', () => {
  const linked = linkWizardRegion(empty(), catalog);
  const ao = linked.content.aos[0];
  ao.workouts = [
    { id: crypto.randomUUID(), day: 'sun', time: '06:00' },
    { id: crypto.randomUUID(), day: 'thu', time: '05:00' },
    { id: crypto.randomUUID(), day: 'mon', time: '06:00' },
    { id: crypto.randomUUID(), day: 'mon', time: '05:00' },
    { id: crypto.randomUUID(), day: 'sat', time: '06:00' },
  ];
  linked.route = { step: 'ao-editor', id: ao.id, page: 0 };
  const before = structuredClone(ao.workouts);
  const view = wizardView({
    ...linked,
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: crypto.randomUUID(),
    actorUserId: 'UADMIN',
    version: 1,
    status: 'editing',
    expiresAt: new Date(),
  });
  const schedule = view.blocks.find(
    (block) =>
      'text' in block &&
      typeof block.text === 'object' &&
      block.text?.text.startsWith('*Workouts*'),
  );
  assert.ok(schedule && 'text' in schedule && typeof schedule.text === 'object');
  assert.equal(schedule.text?.text, '*Workouts*');
  const rows = view.blocks[view.blocks.indexOf(schedule) + 1];
  assert.ok('text' in rows && typeof rows.text === 'object');
  assert.deepEqual(rows.text, {
    type: 'plain_text',
    text: 'Monday · 05:00 America/Chicago\nMonday · 06:00 America/Chicago\nThursday · 05:00 America/Chicago\nSaturday · 06:00 America/Chicago\nSunday · 06:00 America/Chicago',
  });
  assert.equal('fields' in rows, false);
  assert.doesNotMatch(JSON.stringify(view), /```/);
  assert.deepEqual(ao.workouts, before);
  assert.ok(
    view.blocks.findIndex((b) => 'block_id' in b && b.block_id === 'ao_channel') <
      view.blocks.indexOf(schedule),
  );
});

test('setup rejects missing official region/AO references even when manual directory facts are supplied', () => {
  const input = wizardProposal(linkWizardRegion(empty(), catalog)).configuration;
  assert.throws(
    () => validateSetup({ ...input, f3NationRegionId: undefined }),
    /F3_REGION_REQUIRED/,
  );
  assert.throws(
    () =>
      validateSetup({ ...input, aos: input.aos.map((a) => ({ ...a, f3NationAoId: undefined })) }),
    /F3_AO_MAPPING_REQUIRED/,
  );
});
