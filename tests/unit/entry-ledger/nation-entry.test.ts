import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canonicalNationInput,
  nationFacts,
  nationInputSchema,
  sameNationFacts,
} from '../../../src/modules/entry-ledger/nation-entry-rules.ts';

const raw = {
  trustedBotUserId: 'UF3',
  eventInstanceId: 30,
  regionId: 10,
  aoId: 20,
  aoName: 'Test',
  localDate: '2026-12-01',
  localStartTime: '23:30',
  timezone: 'America/Los_Angeles',
  source: { channelId: 'CDR', messageTs: '1796200000.000001' },
  identities: [{ f3UserId: 1, userId: 'UPAX', isQ: true }],
  temperatureF: 20.5,
  weatherSource: 'nws',
  observedAt: '2026-12-02T07:30:00Z',
  fetchedAt: new Date('2026-12-02T08:00:00Z'),
};
test('F3 Nation App facts preserve original context and raw weather, but determine competition date in its timezone', () => {
  const facts = nationFacts(
    raw,
    'nation:10:20',
    'America/New_York',
    new Date('2026-12-03T00:00:00Z'),
  );
  assert.equal(facts.workoutReference.localDate, '2026-12-02');
  assert.equal(facts.workoutReference.localStartTime, '02:30');
  assert.equal(facts.workoutReference.startAtUtc.toISOString(), '2026-12-02T07:30:00.000Z');
  assert.equal(facts.temperatureSnapshot.temperatureF, 20.5);
  assert.equal(facts.temperatureF, 21);
  assert.equal(facts.nationReference.localDate, '2026-12-01');
  assert.deepEqual(facts.paxUserIds, ['UPAX']);
  assert.deepEqual(facts.sourceQUserIds, ['UPAX']);
  assert.equal(
    sameNationFacts(facts, {
      ...facts,
      temperatureSnapshot: { ...facts.temperatureSnapshot, fetchedAt: new Date() },
    }),
    true,
  );
  assert.equal(sameNationFacts(facts, { ...facts, paxUserIds: [] }), false);
  for (const change of [
    { localDate: '2026-02-30' },
    { localDate: '2026-11-01', localStartTime: '01:30' },
    { localDate: '2027-12-01' },
    { temperatureF: 120.1 },
  ])
    assert.throws(() =>
      nationFacts({ ...raw, ...change }, 'nation:10:20', 'UTC', new Date('2026-12-03T00:00:00Z')),
    );
});

test('live Backblast aliases preserve accepted manual provenance and remain a fact no-op', () => {
  const input = nationInputSchema.parse(raw);
  const manual = nationInputSchema.parse({
    ...raw,
    linkOrigin: 'manual',
    trustedBotUserId: undefined,
    destinationChannelId: 'CAO',
  });
  const before = nationFacts(manual, 'AO', 'UTC', raw.fetchedAt);
  const after = nationFacts(
    canonicalNationInput(input, before.nationReference, false),
    'AO',
    'UTC',
    raw.fetchedAt,
  );
  assert.equal(sameNationFacts(before, after), true);
  assert.equal(after.nationReference.trustedBotUserId, undefined);
  assert.equal(after.nationReference.destinationChannelId, 'CAO');
  assert.deepEqual(canonicalNationInput(input, undefined, false), input);
  const changed = canonicalNationInput(
    { ...input, temperatureF: 10 },
    before.nationReference,
    false,
  );
  assert.equal(changed.temperatureF, 10);
  const withProof = { ...before.nationReference, trustedBotUserId: 'UORIGINAL' };
  assert.equal(canonicalNationInput(input, withProof, true).trustedBotUserId, 'UORIGINAL');
});
