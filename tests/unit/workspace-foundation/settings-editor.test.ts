import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyWizardAction,
  initialWizard,
  mergeWizardValues,
  steps,
  wizardProposal,
} from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import { scopedConfiguration } from '../../../src/modules/workspace-foundation/settings-editor.ts';

const config = {
  regionName: 'Region',
  f3NationRegionId: 10,
  timezone: 'UTC',
  aos: [],
  scoringBands: [{ minF: -40, maxF: 120, points: 1 }],
  automaticBackblastRepliesEnabled: false,
};
test('standalone integration saves isolate the group from a stale wizard snapshot', () => {
  assert.deepEqual(
    scopedConfiguration(
      'integrations',
      { ...config, timezone: 'America/Chicago' },
      { ...config, automaticBackblastRepliesEnabled: true, trustedF3BotUserId: 'UBOT' },
    ),
    {
      ...config,
      timezone: 'America/Chicago',
      automaticBackblastRepliesEnabled: true,
      trustedF3BotUserId: 'UBOT',
    },
  );
});
test('administrators is the final setup step; standalone navigation goes to review', () => {
  assert.equal(steps.at(-2), 'administrators');
  const draft = initialWizard(
    { configuration: undefined, seasons: [], scoringReadOnly: false },
    config,
  );
  const next = applyWizardAction(
    {
      ...draft,
      mode: 'standalone',
      group: 'integrations',
      route: { step: 'integrations', page: 0 },
    },
    'next',
  );
  assert.equal(next.route.step, 'review');
  assert.equal(wizardProposal(next).group, 'integrations');
});

function twoSeasonEditor() {
  const first = {
    id: crypto.randomUUID(),
    selector: 'first',
    label: 'First',
    startDate: '2026-11-01',
    endDate: '2026-11-30',
    version: 1,
    locked: false,
    scoringBands: [{ minF: -40, maxF: 120, points: 1 }],
  };
  const second = {
    id: crypto.randomUUID(),
    selector: 'second',
    label: 'Second',
    startDate: '2026-12-01',
    endDate: '2026-12-31',
    version: 1,
    locked: false,
    scoringBands: [{ minF: -40, maxF: 120, points: 9 }],
  };
  const initial = initialWizard(
    { configuration: undefined, seasons: [first, second], scoringReadOnly: false },
    config,
  );
  return {
    first,
    second,
    editor: {
      ...initial,
      mode: 'standalone' as const,
      group: 'seasons' as const,
      selectedSeasonId: first.id,
      route: { step: 'season-editor' as const, id: first.id, page: 0 },
    },
  };
}

test('returning from season A to the list and editing B retargets both details and policy without changing A', () => {
  const { first, second, editor } = twoSeasonEditor();
  const list = applyWizardAction(editor, 'back');
  const other = applyWizardAction(list, 'edit_season', second.id);
  assert.equal(other.route.id, second.id);
  const proposal = wizardProposal(other);
  assert.equal(proposal.selectedSeasonId, second.id);
  assert.deepEqual(proposal.configuration.scoringBands, second.scoringBands);
  assert.deepEqual(
    proposal.seasons.find((s) => s.id === first.id)?.scoringBands,
    first.scoringBands,
  );
});

test('returning from season A to the list and removing B scopes deletion to B', () => {
  const { first, second, editor } = twoSeasonEditor();
  const list = applyWizardAction(editor, 'back');
  const removed = applyWizardAction(list, 'remove_season', second.id);
  const proposal = wizardProposal(applyWizardAction(removed, 'next'));
  assert.notEqual(proposal.selectedSeasonId, first.id);
  assert.deepEqual(
    proposal.seasons.map((s) => s.id),
    [first.id],
  );
});

import { refreshSettingsEditor } from '../../../src/modules/workspace-foundation/settings-editor.ts';

test('explicit settings refresh adopts current versions and unrelated groups while preserving only the selected proposal', () => {
  const initial = initialWizard(
    { configuration: undefined, seasons: [], scoringReadOnly: false },
    config,
  );
  const current = {
    ...initial,
    expectedRevision: 7,
    expectedSeasons: [{ id: initial.content.seasons[0].id, version: 3 }],
    content: {
      ...initial.content,
      regionName: 'Current region',
      timezone: 'America/Chicago',
      replies: false,
      sourceUserId: 'UCURRENT',
    },
  };
  const retained = {
    ...initial,
    mode: 'standalone' as const,
    group: 'integrations' as const,
    route: { step: 'review' as const, page: 0 },
    content: {
      ...initial.content,
      regionName: 'Stale region',
      replies: true,
      sourceUserId: 'UPROPOSED',
      bands: [{ id: crypto.randomUUID(), minF: '-40', maxF: '120', points: '99' }],
    },
  };
  const before = structuredClone(current);
  const refreshed = refreshSettingsEditor(current, retained);
  assert.equal(refreshed.expectedRevision, 7);
  assert.deepEqual(refreshed.expectedSeasons, current.expectedSeasons);
  assert.equal(refreshed.content.regionName, 'Current region');
  assert.equal(refreshed.content.timezone, 'America/Chicago');
  assert.deepEqual(refreshed.content.bands, current.content.bands);
  assert.equal(refreshed.content.replies, true);
  assert.equal(refreshed.content.sourceUserId, 'UPROPOSED');
  assert.equal(refreshed.route.step, 'review');
  assert.deepEqual(current, before);
});

test('Back from setup scoring retains a season’s ranges when another season is visited', () => {
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  let draft = initialWizard(
    {
      configuration: undefined,
      seasons: [
        {
          id: first,
          selector: 'first',
          label: 'First',
          startDate: '2026-01-01',
          endDate: '2026-01-31',
          version: 1,
          locked: false,
          scoringBands: config.scoringBands,
        },
        {
          id: second,
          selector: 'second',
          label: 'Second',
          startDate: '2026-02-01',
          endDate: '2026-02-28',
          version: 1,
          locked: false,
          scoringBands: config.scoringBands,
        },
      ],
      scoringReadOnly: false,
    },
    config,
  );
  draft.selectedSeasonId = first;
  draft.route = { step: 'scoring', page: 0 };
  draft.content.bands = [{ id: crypto.randomUUID(), minF: '-40', maxF: '120', points: '8' }];
  draft = applyWizardAction(draft, 'back');
  draft = applyWizardAction(draft, 'edit_season', second);
  draft = applyWizardAction(draft, 'season_scoring');
  draft = applyWizardAction(draft, 'select_scoring_season', first);
  assert.equal(draft.content.bands[0].points, '8');
});

test('Back after a proposed season removal returns to a usable list without reviving the removed row', () => {
  const { first, second, editor } = twoSeasonEditor();
  const removed = applyWizardAction(editor, 'remove_current_season');
  const returned = applyWizardAction(removed, 'back');
  assert.equal(returned.route.step, 'seasons');
  assert.equal(returned.route.id, undefined);
  assert.deepEqual(
    returned.content.seasons.map((s) => s.id),
    [second.id],
  );
  assert.equal(returned.selectedSeasonId, first.id);
});

test('downrange selection is isolated to Integrations and null clear differs from an omitted legacy field', () => {
  const saved = { ...config, downrangeChannelId: 'CDOWN' };
  assert.equal(
    scopedConfiguration('integrations', saved, { ...config, downrangeChannelId: null })
      .downrangeChannelId,
    null,
  );
  assert.equal(scopedConfiguration('integrations', saved, config).downrangeChannelId, 'CDOWN');
  assert.equal(
    scopedConfiguration('region', saved, { ...config, downrangeChannelId: null })
      .downrangeChannelId,
    'CDOWN',
  );
  const d = initialWizard({ configuration: undefined, seasons: [], scoringReadOnly: false }, saved);
  assert.equal(d.content.downrangeChannelId, 'CDOWN');
  d.route = { step: 'integrations', page: 0 };
  assert.equal(wizardProposal(mergeWizardValues(d, {})).configuration.downrangeChannelId, 'CDOWN');
  const cleared = mergeWizardValues(d, {
    downrange_channel: { value: { selected_channel: null } },
  });
  assert.equal(wizardProposal(cleared).configuration.downrangeChannelId, null);
  assert.equal(d.content.downrangeChannelId, 'CDOWN');
});

test('refresh adopts a saved downrange choice for old cached forms while retaining an explicit clear', () => {
  const initial = initialWizard(
    { configuration: undefined, seasons: [], scoringReadOnly: false },
    config,
  );
  const current = { ...initial, content: { ...initial.content, downrangeChannelId: 'CCURRENT' } };
  const old = { ...initial, mode: 'standalone' as const, group: 'integrations' as const };
  assert.equal(refreshSettingsEditor(current, old).content.downrangeChannelId, 'CCURRENT');
  assert.equal(
    refreshSettingsEditor(current, { ...old, content: { ...old.content, downrangeChannelId: '' } })
      .content.downrangeChannelId,
    '',
  );
});
