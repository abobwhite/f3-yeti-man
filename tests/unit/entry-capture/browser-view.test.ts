import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserState } from '../../../src/modules/entry-capture/browser-state.ts';
import {
  browserDetail,
  browserError,
  browserHomeBlocks,
  browserView,
  lifecycleView,
} from '../../../src/modules/entry-capture/browser-view.ts';
import type { AdminEntryList } from '../../../src/modules/entry-ledger/admin-entries.ts';
import { lifecycleEntry } from '../../../src/modules/entry-ledger/admin-entry-rules.ts';
import {
  buildSavedEntry,
  parseSaveCommand,
} from '../../../src/modules/entry-ledger/entry-rules.ts';
import { validateWorkoutReference } from '../../../src/modules/entry-ledger/workout-reference.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

function fixture() {
  const f = manualFixture();
  const c = {
    teamId: 'TONE',
    regionId: f.config.regionId,
    actorUserId: 'UADMIN',
    installationId: 'TONE',
  };
  const input = parseSaveCommand(
    {
      reference: { ...f.values, offset: undefined, timezone: 'UTC' },
      temperatureF: 20,
      reason: 'Create',
    },
    0,
    1,
    'save',
  ).input;
  const facts = validateWorkoutReference(
    input.reference,
    new Set([f.aoId]),
    new Set(['UPAX']),
    f.now,
  );
  const entry = buildSavedEntry(c, null, facts, input, 20, f.config, crypto.randomUUID(), f.now);
  const season = {
    _id: entry.seasonId,
    seasonId: entry.seasonId,
    teamId: c.teamId,
    regionId: c.regionId,
    selector: 'test',
    label: 'Test',
    startDate: '2026-11-01',
    endDate: '2026-12-31',
    timezone: 'UTC',
    locked: false,
    version: 1,
    mutationFence: 1,
    createdAt: f.now,
    createdBy: 'UADMIN',
    updatedAt: f.now,
    updatedBy: 'UADMIN',
  };
  const state: BrowserState = {
    _id: crypto.randomUUID(),
    ...c,
    query: { season: entry.seasonId, status: 'active', sort: 'newest' },
    expiresAt: f.now,
    createdAt: f.now,
  };
  const row = { entry, season, aoName: 'Test AO' };
  const list: AdminEntryList = {
    query: state.query,
    config: f.config,
    seasons: [season],
    rows: [row],
    total: 1,
    selectionRequired: false,
  };
  return { f, c, state, row, list };
}
test('browser keeps complete lists unified until Slack capacity and clearly labels filters/status/locks', () => {
  const { state, list } = fixture();
  assert.ok(JSON.stringify(browserHomeBlocks()).includes('Manage Entries'));
  const view = browserView(state, list);
  assert.ok(!JSON.stringify(view).includes('Continue list'));
  const full = browserView(state, {
    ...list,
    rows: Array.from({ length: 93 }, () => list.rows[0]),
    total: 93,
  });
  assert.equal(full.blocks.length, 100);
  const split = browserView(state, {
    ...list,
    rows: Array.from({ length: 92 }, () => list.rows[0]),
    total: 94,
    nextCursor: crypto.randomUUID(),
  });
  assert.equal(split.blocks.length, 100);
  assert.match(JSON.stringify(view), /Test AO.*2026/);
  assert.ok(JSON.stringify(view).includes('<@UPAX>'));
  assert.ok(
    !view.blocks.some(
      (b) => 'text' in b && JSON.stringify(b.text).includes(list.rows[0].entry.entryId),
    ),
  );
  assert.match(
    JSON.stringify(browserView(state, { ...list, rows: [], total: 0 })),
    /No entries match/,
  );
  assert.match(
    JSON.stringify(browserView(state, { ...list, rows: [], selectionRequired: true })),
    /Select a season/,
  );
  const overflow = browserView(
    { ...state, cursor: crypto.randomUUID() },
    { ...list, nextCursor: crypto.randomUUID() },
  );
  assert.match(JSON.stringify(overflow), /single-view capacity/);
  assert.match(JSON.stringify(overflow), /Continue list/);
});
test('details hide mutations on locked/pending seasons and only allow restore for archived entries', () => {
  const { state, row, f } = fixture();
  assert.ok(JSON.stringify(browserDetail(state, row)).includes('yeti_browser_modify'));
  for (const season of [
    { ...row.season, locked: true },
    { ...row.season, pendingScoringOperationId: crypto.randomUUID() },
  ]) {
    const text = JSON.stringify(browserDetail(state, { ...row, season }));
    assert.ok(!text.includes('yeti_browser_modify'));
    assert.ok(!text.includes('yeti_browser_lifecycle'));
  }
  const archived = lifecycleEntry(row.entry, 'archive', 1, 'Mistake', 'UADMIN', f.now);
  const detail = browserDetail(state, { ...row, entry: archived });
  assert.match(JSON.stringify(detail), /Restore/);
  assert.match(JSON.stringify(detail), /Mistake/);
  assert.ok(!JSON.stringify(detail).includes('yeti_browser_modify'));
  const confirm = lifecycleView(state._id, row, 'key');
  assert.equal(confirm.submit.text, 'Confirm archive');
  assert.ok(confirm.notify_on_close);
  assert.match(JSON.stringify(confirm), /removes/);
  assert.equal(
    lifecycleView(state._id, { ...row, entry: archived }, 'restore').submit.text,
    'Confirm restore',
  );
  for (const code of [
    'FORBIDDEN',
    'SCORING_UPDATE',
    'SEASON_LOCKED',
    'VERSION_CONFLICT',
    'BROWSER_EXPIRED',
    'BROWSER_FILTER_INVALID',
    'OTHER',
  ])
    assert.ok(browserError(new Error(code)).length > 20);
});

test('admin entry presentation uses requested names, concise scores and footer navigation', () => {
  const { state, row, list } = fixture();
  row.entry.pointsPerPax = 1;
  assert.match(JSON.stringify(browserHomeBlocks()), /Manage Entries/);
  assert.equal(browserView(state, list).title.text, 'Entries');
  assert.ok(!JSON.stringify(browserView(state, list)).includes('Refresh'));
  assert.match(JSON.stringify(browserView(state, list)), /Clear filters/);
  const detail = browserDetail(state, row);
  assert.equal(detail.title.text, 'Entry');
  assert.equal(detail.submit.text, 'Back');
  assert.match(JSON.stringify(detail), /1 point/);
  assert.ok(!JSON.stringify(detail).includes('per PAX'));
  assert.equal(lifecycleView(state._id, row, 'test').close.text, 'Back');
});
