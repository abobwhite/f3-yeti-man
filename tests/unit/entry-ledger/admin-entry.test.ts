import assert from 'node:assert/strict';
import test from 'node:test';
import {
  lifecycleEntry,
  parseAdminQuery,
} from '../../../src/modules/entry-ledger/admin-entry-rules.ts';
import {
  buildSavedEntry,
  parseSaveCommand,
} from '../../../src/modules/entry-ledger/entry-rules.ts';
import { validateWorkoutReference } from '../../../src/modules/entry-ledger/workout-reference.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('admin query defaults and invalid filters fail without broadening', () => {
  assert.deepEqual(parseAdminQuery({}), { season: 'current', status: 'active', sort: 'newest' });
  for (const value of [
    { aoId: 'bad' },
    { paxUserId: '' },
    { status: 'hidden' },
    { sort: 'created' },
    { season: 'bad' },
  ])
    assert.throws(() => parseAdminQuery(value));
});
test('lifecycle preserves identity/facts, records archive attribution, clears only current archive on restore', () => {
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
      reason: 'Created',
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
  const archived = lifecycleEntry(entry, 'archive', entry.version, 'Why', c.actorUserId, f.now);
  assert.equal(archived.status, 'archived');
  assert.equal(archived.entryId, entry.entryId);
  assert.deepEqual(archived.workoutReference, entry.workoutReference);
  assert.equal(archived.archiveReason, 'Why');
  assert.equal(archived.archivedBy, 'UADMIN');
  assert.equal(lifecycleEntry(archived, 'archive', 1, 'Again', 'UADMIN', f.now), archived);
  assert.throws(
    () => lifecycleEntry(archived, 'restore', 1, 'Reason', 'UADMIN', f.now),
    /VERSION_CONFLICT/,
  );
  const restored = lifecycleEntry(archived, 'restore', 2, 'Correction', 'UADMIN', f.now);
  assert.equal(restored.status, 'active');
  assert.equal(restored.version, 3);
  assert.equal(restored.archiveReason, undefined);
  assert.deepEqual(restored.paxUserIds, entry.paxUserIds);
  assert.throws(() => lifecycleEntry(entry, 'archive', 1, '  ', 'UADMIN', f.now));
});
