import assert from 'node:assert/strict';
import test from 'node:test';
import {
  legacySeasonPolicy,
  seasonPolicyConfiguration,
} from '../../../src/modules/entry-ledger/season-policy.ts';

const a = {
  scoringPolicyId: 'a',
  scoringPolicyRevision: 1,
  bands: [{ minF: -40, maxF: 120, points: 3 }],
};
const b = { ...a, scoringPolicyId: 'b', bands: [{ minF: -40, maxF: 120, points: 9 }] };
test('migration chooses the published season reference before the regional template', () => {
  assert.deepEqual(legacySeasonPolicy({ publishedScoring: b }, [a], a), {
    scoringPolicyId: 'b',
    scoringPolicyRevision: 1,
  });
  assert.deepEqual(legacySeasonPolicy({}, [b, b], a), {
    scoringPolicyId: 'b',
    scoringPolicyRevision: 1,
  });
  assert.throws(() => legacySeasonPolicy({}, [a, b], a), /AMBIGUOUS/);
  assert.deepEqual(legacySeasonPolicy({}, [], a), {
    scoringPolicyId: 'a',
    scoringPolicyRevision: 1,
  });
});
test('entry configuration resolves applied season bands without adopting the desired or template policy', () => {
  const config = {
    scoringBands: a.bands,
    scoringPolicyId: 'a',
    scoringPolicyRevision: 1,
    revision: 4,
  };
  const resolved = seasonPolicyConfiguration(config, { applied: b, desired: a, schemaVersion: 1 });
  assert.equal(resolved.scoringPolicyId, 'b');
  assert.deepEqual(resolved.scoringBands, b.bands);
  assert.equal(resolved.revision, 4);
  assert.equal(config.scoringPolicyId, 'a');
});
