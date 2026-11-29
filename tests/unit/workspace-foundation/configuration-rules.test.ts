import assert from 'node:assert/strict';
import test from 'node:test';
import {
  configurationChange,
  establishesMapping,
} from '../../../src/modules/workspace-foundation/configuration-rules.ts';
import {
  wizardError,
  wizardNotice,
} from '../../../src/modules/workspace-foundation/configuration-wizard/errors.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('configuration changes preserve stable historical AO identities, retain policies on metadata edits and gate migrations', () => {
  const { config } = manualFixture();
  const next = { ...config, regionName: 'Renamed', aos: [config.aos[0]] };
  const change = configurationChange(config, next, true);
  assert.equal(change.policyChanged, false);
  assert.equal(change.configuration.aos.find((a) => a.aoId === config.aos[1].aoId)?.active, false);
  assert.equal(config.aos[1].active, true);
  assert.equal(configurationChange(undefined, config, false).policyChanged, true);
  assert.throws(
    () => configurationChange(undefined, config, true),
    /CONFIGURATION_HISTORY_UNAVAILABLE/,
  );
  assert.throws(
    () => configurationChange(config, { ...config, timezone: 'America/Chicago' }, true),
    /TIMEZONE_HISTORY_READ_ONLY/,
  );
  assert.throws(
    () =>
      configurationChange(
        config,
        { ...config, scoringBands: [{ minF: -40, maxF: 120, points: 7 }] },
        true,
      ),
    /SCORING_HISTORY_READ_ONLY/,
  );
  assert.throws(
    () =>
      configurationChange(
        config,
        { ...config, aos: [{ ...config.aos[0], channelId: 'CMOVED' }] },
        true,
      ),
    /AO_CHANNEL_HISTORY_READ_ONLY/,
  );
  assert.equal(
    configurationChange(
      config,
      { ...config, aos: [{ ...config.aos[0], channelId: 'CMOVED' }] },
      false,
    ).configuration.aos[0].channelId,
    'CMOVED',
  );
  const ao = config.aos[0];
  assert.equal(establishesMapping(undefined, ao), true);
  assert.equal(establishesMapping(ao, ao), false);
  assert.equal(establishesMapping({ ...ao, active: false }, ao), true);
  assert.equal(establishesMapping(ao, { ...ao, channelId: 'CNEW' }), true);
});
test('expected eligibility and validation failures are actionable; transient errors and external details are not echoed', () => {
  for (const code of [
    'CONFIGURATION_HISTORY_UNAVAILABLE',
    'CONFIGURATION_REVISION_CONFLICT',
    'SEASON_CATALOG_CONFLICT',
    'SCORING_HISTORY_READ_ONLY',
    'AO_CHANNEL_HISTORY_READ_ONLY',
    'TIMEZONE_HISTORY_READ_ONLY',
    'SEASON_LOCKED',
    'SEASON_HAS_HISTORY',
    'SEASON_RETAINED_ENTRIES',
    'SEASON_OVERLAP',
    'SEASON_REQUIRED',
    'DUPLICATE_SEASON',
    'AO_CHANNEL_NAME_REQUIRED',
    'TRUSTED_F3_BOT_REQUIRED',
    'TRUSTED_F3_BOT_INVALID',
    'ACTIVE_AO_REQUIRED',
    'AO_SCHEDULE_REQUIRED',
    'DUPLICATE_AO_OR_CHANNEL',
    'DUPLICATE_AO_SCHEDULE_SLOT',
    'NOT_FOUND_OR_FORBIDDEN',
    'Destination is not a writable local public channel.',
    'Actor is not a channel member.',
    'User is not an eligible local workspace member.',
    'Unable to verify channel membership.',
    'REGION_TIMEZONE_INVALID',
  ])
    assert.ok(wizardError(new Error(code)));
  assert.match(wizardError({ data: { error: 'not_in_channel' } }) ?? '', /channel/);
  assert.equal(wizardError({ data: { error: 'rate_limited' } }), undefined);
  assert.equal(wizardError(new Error('NETWORK: sensitive')), undefined);
  assert.equal(wizardError(null), undefined);
  assert.equal(wizardNotice(new Error('Sensitive transport detail')).includes('Sensitive'), false);
  assert.equal(wizardNotice(new Error('Region name is required.')), 'Region name is required.');
});
