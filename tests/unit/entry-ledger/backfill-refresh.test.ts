import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import {
  backfillAuditReason,
  backfillRefreshRevision,
} from '../../../src/modules/entry-ledger/backfill-refresh-migration.ts';

test('backfill refresh upgrades require matching immutable tenant and entry provenance', () => {
  const regionId = crypto.randomUUID(),
    entryId = crypto.randomUUID();
  const revision = {
    _id: new ObjectId(),
    reason: backfillAuditReason,
    version: 1,
    teamId: 'TONE',
    regionId,
    entryId,
    after: {
      teamId: 'TONE',
      regionId,
      entryId,
      nationReference: { linkOrigin: 'manual', eventInstanceId: 30 },
    },
  };
  assert.deepEqual(backfillRefreshRevision(revision), revision);
  for (const after of [
    { ...revision.after, teamId: 'TTWO' },
    { ...revision.after, regionId: crypto.randomUUID() },
    { ...revision.after, entryId: crypto.randomUUID() },
    { ...revision.after, nationReference: undefined },
  ])
    assert.throws(() => backfillRefreshRevision({ ...revision, after }));
  assert.throws(() => backfillRefreshRevision({ ...revision, reason: 'Manual capture' }));
  assert.throws(() => backfillRefreshRevision({ ...revision, version: 2 }));
});
