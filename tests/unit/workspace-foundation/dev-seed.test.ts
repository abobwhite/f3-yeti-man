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

const profile = () => ({ teamId: 'TTEST', aos: [{ name: 'Sandbox AO', channelId: 'CAO' }] });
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
  assert.deepEqual(result.configuration.aos[0].schedule, { mon: ['05:15'], wed: ['05:30'] });
  const custom = buildDevSeed({
    ...profile(),
    regionName: 'Custom',
    timezone: 'UTC',
    scoringBands: [{ minF: -40, maxF: 120, points: 8 }],
    seasons: [
      { selector: 'winter', label: 'Winter', startDate: '2026-01-01', endDate: '2026-12-31' },
    ],
  });
  assert.equal(custom.configuration.regionName, 'Custom');
  assert.equal(custom.configuration.scoringBands[0].points, 8);
  assert.equal(custom.seasons[0].selector, 'winter');
});
test('default example binds General/Random AOs with two and three varied weekly workouts; omitted schedules match', () => {
  const example = JSON.parse(
    readFileSync(new URL('../../../config/dev-seed.example.json', import.meta.url), 'utf8'),
  );
  example.teamId = 'TTEST';
  example.aos[0].channelId = 'CGENERAL';
  example.aos[1].channelId = 'CRANDOM';
  const { configuration } = buildDevSeed(example);
  assert.deepEqual(
    configuration.aos.map((ao) => ao.name),
    ['General AO', 'Random AO'],
  );
  assert.deepEqual(
    configuration.aos.map((ao) => Object.values(ao.schedule).flat().length),
    [2, 3],
  );
  const days = new Set(configuration.aos.flatMap((ao) => Object.keys(ao.schedule)));
  assert.ok(days.size >= 3);
  const starts = new Set(configuration.aos.flatMap((ao) => Object.values(ao.schedule).flat()));
  assert.deepEqual(starts, new Set(['05:15', '05:30', '06:30']));
  const omitted = buildDevSeed({
    ...example,
    aos: example.aos.map(({ schedule: _schedule, ...ao }: { schedule: unknown }) => ao),
  });
  assert.deepEqual(
    omitted.configuration.aos.map((ao) => ao.schedule),
    configuration.aos.map((ao) => ao.schedule),
  );
  const custom = buildDevSeed({
    ...example,
    aos: [{ ...example.aos[0], schedule: { sat: ['06:17'] } }],
  });
  assert.deepEqual(custom.configuration.aos[0].schedule, { sat: ['06:17'] });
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
