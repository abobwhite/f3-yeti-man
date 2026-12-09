import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nationFactFingerprint,
  parseNationTemperature,
} from '../../../src/modules/entry-capture/nation-edit-rules.ts';

test('manual Nation input accepts exact finite Fahrenheit decimals and rejects empty, unsafe and out-of-range values', () => {
  for (const text of ['', ' ', 'abc', 'Infinity', '-40.1', '120.1', '1e999'])
    assert.throws(() => parseNationTemperature(text));
  assert.equal(parseNationTemperature('-0.5'), -0.5);
  assert.equal(parseNationTemperature('20.5'), 20.5);
});
test('preview fingerprints ignore fetch clocks but change when official scoring facts or weather change', () => {
  const base = {
    eventInstanceId: 30,
    regionId: 10,
    aoId: 20,
    aoName: 'AO',
    source: { channelId: 'CAO', messageTs: '1.1' },
    localDate: '2026-12-02',
    localStartTime: '05:30',
    timezone: 'UTC',
    identities: [{ f3UserId: 1, userId: 'UPAX', isQ: true }],
    fetchedAt: new Date(),
  };
  const a = nationFactFingerprint(base);
  assert.equal(nationFactFingerprint({ ...base, fetchedAt: new Date(0) }), a);
  assert.notEqual(nationFactFingerprint({ ...base, identities: [] }), a);
  assert.notEqual(nationFactFingerprint({ ...base, aoId: 21 }), a);
});
