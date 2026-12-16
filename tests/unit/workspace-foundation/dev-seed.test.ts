import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { devOptions } from '../../../scripts/dev-options.mjs';
import {
  buildDevSeed,
  loadDevSeed,
  requireLocalDevSeed,
} from '../../../src/dev/configuration-seed.ts';

const profile = () => ({
  teamId: 'TTEST',
  f3NationRegionId: 10,
  aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
});
test('dev seed is opt-in and argument parsing preserves memory/Docker modes', () => {
  assert.deepEqual(devOptions(['memory']), { mode: 'memory' });
  assert.deepEqual(devOptions(['docker', '--seed']), {
    mode: 'docker',
    seedFile: '.dev-seed.json',
  });
  assert.deepEqual(devOptions(['memory', '--seed', 'custom.json']), {
    mode: 'memory',
    seedFile: 'custom.json',
  });
  for (const args of [
    [],
    ['external'],
    ['memory', '--force'],
    ['memory', '--seed', '--force'],
    ['memory', '--seed', 'one', 'two'],
  ])
    assert.throws(() => devOptions(args));
});
test('local seed rejects production, external modes and nonlocal database targets', () => {
  const env = { DEV_DB_MODE: 'memory', MONGODB_URI: 'mongodb://127.0.0.1:1234/?replicaSet=test' };
  assert.doesNotThrow(() => requireLocalDevSeed(env));
  assert.doesNotThrow(() => requireLocalDevSeed({ ...env, DEV_DB_MODE: 'docker' }));
  for (const patch of [
    { NODE_ENV: 'production' },
    { DEV_DB_MODE: 'external' },
    { MONGODB_URI: '' },
    { MONGODB_URI: 'mongodb+srv://remote.example/' },
    { MONGODB_URI: 'mongodb://remote.example/' },
    { MONGODB_URI: 'mongodb://user:password@localhost/' },
  ])
    assert.throws(() => requireLocalDevSeed({ ...env, ...patch }), /DEV_SEED_LOCAL_ONLY/);
});
test('minimal profiles produce usable defaults around region-local today, while custom settings are retained', () => {
  const result = buildDevSeed(profile(), new Date('2027-01-01T01:00:00Z'));
  assert.equal(result.configuration.timezone, 'America/Chicago');
  assert.equal(result.configuration.automaticBackblastRepliesEnabled, false);
  assert.equal(result.configuration.scoringBands.length, 6);
  assert.equal(result.seasons[0].startDate, '2026-10-02');
  assert.equal(result.seasons[0].endDate, '2027-03-31');
  assert.equal(result.seasons[0].locked, false);
  assert.deepEqual(result.configuration.aos[0].schedule, {});
  assert.equal(result.configuration.regionName, '');
  assert.equal(result.configuration.aos[0].name, '');
  const custom = buildDevSeed({
    ...profile(),
    timezone: 'UTC',
    scoringBands: [{ minF: -40, maxF: 120, points: 8 }],
    seasons: [
      { selector: 'winter', label: 'Winter', startDate: '2026-01-01', endDate: '2026-12-31' },
    ],
  });
  assert.equal(custom.configuration.f3NationRegionId, 10);
  assert.equal(custom.configuration.scoringBands[0].points, 8);
  assert.equal(custom.seasons[0].selector, 'winter');
});
test('seed captures only official references and channel mappings; manual directory fields are rejected', () => {
  const example = JSON.parse(
    readFileSync(new URL('../../../config/dev-seed.example.json', import.meta.url), 'utf8'),
  );
  example.teamId = 'TTEST';
  example.aos[0].channelId = 'CAO';
  assert.equal(buildDevSeed(example).configuration.f3NationRegionId, 12345);
  for (const input of [
    { ...profile(), regionName: 'Manual' },
    { ...profile(), aos: [{ ...profile().aos[0], name: 'Manual' }] },
    { ...profile(), aos: [{ ...profile().aos[0], schedule: { mon: ['05:30'] } }] },
    { ...profile(), f3NationRegionId: undefined },
  ])
    assert.throws(() => buildDevSeed(input));
});
test('invalid seed profiles fail before installation or configuration writes', () => {
  for (const input of [
    { ...profile(), token: 'forbidden' },
    { ...profile(), teamId: 'not-an-id' },
    { ...profile(), timezone: 'Invalid/Zone' },
    { ...profile(), automaticBackblastRepliesEnabled: true },
    { ...profile(), aos: [] },
    { ...profile(), aos: [profile().aos[0], profile().aos[0]] },
    { ...profile(), seasons: [{ selector: 'bad', label: 'Bad', startDate: '2026-01-01' }] },
    {
      ...profile(),
      seasons: [{ selector: 'bad', label: 'Bad', startDate: '2026-12-31', endDate: '2026-01-01' }],
    },
  ])
    assert.throws(() => buildDevSeed(input));
  const season = { selector: 'one', label: 'One', startDate: '2026-01-01', endDate: '2026-12-31' };
  assert.throws(
    () => buildDevSeed({ ...profile(), seasons: [season, { ...season, selector: 'two' }] }),
    /DEV_SEED_SEASON_OVERLAP/,
  );
});

test('profile loading is bounded, opt-in and reports invalid files without echoing their contents', () => {
  const folder = mkdtempSync(join(tmpdir(), 'yeti-seed-unit-'));
  const file = join(folder, 'profile.json');
  const env = { DEV_DB_MODE: 'memory', MONGODB_URI: 'mongodb://localhost/', DEV_SEED_FILE: file };
  try {
    assert.equal(loadDevSeed({ NODE_ENV: 'production' }), undefined);
    assert.throws(() => loadDevSeed(env), /DEV_SEED_FILE_UNAVAILABLE/);
    writeFileSync(file, 'invalid private-content');
    assert.throws(
      () => loadDevSeed(env),
      (error) =>
        error instanceof Error &&
        /DEV_SEED_PROFILE_INVALID/.test(error.message) &&
        !error.message.includes('private-content'),
    );
    writeFileSync(file, JSON.stringify({ ...profile(), unexpected: true }));
    assert.throws(() => loadDevSeed(env), /DEV_SEED_PROFILE_INVALID/);
    writeFileSync(file, 'x'.repeat(1_000_001));
    assert.throws(() => loadDevSeed(env), /DEV_SEED_FILE_UNAVAILABLE/);
    writeFileSync(file, JSON.stringify(profile()));
    assert.equal(loadDevSeed(env)?.teamId, 'TTEST');
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('dev seed snapshots explicit per-season ranges and initializes omitted ranges from the template', () => {
  const input = {
    ...profile(),
    scoringBands: [{ minF: -40, maxF: 120, points: 2 }],
    seasons: [
      {
        selector: 'first',
        label: 'First',
        startDate: '2026-01-01',
        endDate: '2026-06-30',
        scoringBands: [{ minF: -40, maxF: 120, points: 7 }],
      },
      { selector: 'second', label: 'Second', startDate: '2026-07-01', endDate: '2026-12-31' },
    ],
  };
  const seed = buildDevSeed(input);
  assert.deepEqual(seed.seasons[0].scoringBands, [{ minF: -40, maxF: 120, points: 7 }]);
  assert.deepEqual(seed.seasons[1].scoringBands, [{ minF: -40, maxF: 120, points: 2 }]);
  assert.notEqual(seed.seasons[1].scoringBands, seed.configuration.scoringBands);
  assert.notEqual(seed.seasons[0].scoringBands, seed.seasons[1].scoringBands);
  input.scoringBands[0].points = 99;
  input.seasons[0].scoringBands![0].points = 88;
  assert.equal(seed.configuration.scoringBands[0].points, 2);
  assert.equal(seed.seasons[0].scoringBands[0].points, 7);
  assert.equal(seed.seasons[1].scoringBands[0].points, 2);
  assert.throws(
    () =>
      buildDevSeed({
        ...input,
        seasons: [{ ...input.seasons[0], scoringBands: [{ minF: -40, maxF: 119, points: 1 }] }],
      }),
    /gap/,
  );
});

test('regional seed credentials remain outside configuration and audit proposals', () => {
  const result = buildDevSeed({ ...profile(), f3NationApiKey: 'private-regional-key' });
  assert.equal(result.apiKey, 'private-regional-key');
  assert.ok(!JSON.stringify(result.configuration).includes('private-regional-key'));
  assert.ok(!JSON.stringify(result.seasons).includes('private-regional-key'));
});
