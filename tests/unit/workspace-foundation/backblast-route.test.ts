import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allowsAutomaticChannel,
  matchesNationBackblastRoute,
} from '../../../src/modules/workspace-foundation/f3-nation/backblast-route.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('F3 Nation App channel proof is scoped to the configured region and active official AO, independently of the AO Slack mapping', () => {
  const { config } = manualFixture();
  const route = { regionId: 10, aoId: 20, channelId: 'CCENTRAL' };
  assert.equal(matchesNationBackblastRoute(config, 'CCENTRAL', route), true);
  assert.equal(allowsAutomaticChannel(config, 'CCENTRAL', route), true);
  assert.equal(allowsAutomaticChannel(config, 'CAO'), true);
  assert.equal(allowsAutomaticChannel(config, 'CCENTRAL'), false);
  for (const invalid of [
    { ...route, regionId: 99 },
    { ...route, aoId: 99 },
    { ...route, channelId: 'COTHER' },
  ])
    assert.equal(matchesNationBackblastRoute(config, 'CCENTRAL', invalid), false);
  assert.equal(
    matchesNationBackblastRoute(
      { ...config, aos: config.aos.map((a) => ({ ...a, active: false })) },
      'CCENTRAL',
      route,
    ),
    false,
  );
  assert.equal(allowsAutomaticChannel({ ...config, downrangeChannelId: 'CDR' }, 'CDR'), true);
});
