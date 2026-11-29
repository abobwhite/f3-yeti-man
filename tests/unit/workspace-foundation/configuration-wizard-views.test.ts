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
  const layout = view.blocks?.find((b) => b.type === 'layout') as FormLayout;
  assert.equal(layout.rows.length, 5);
  assert.ok(layout.rows.every((r) => r.items.length === 3));
  assert.ok(layout.fallback.length);
  assert.match(JSON.stringify(view), /Edit band 1/);
  assert.match(JSON.stringify(view), /Remove band 1/);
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
