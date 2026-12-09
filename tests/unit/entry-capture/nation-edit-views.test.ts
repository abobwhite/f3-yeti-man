import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nationConfirmationView,
  nationEditError,
  nationOperationView,
  nationSearchView,
  nationTemperatureView,
  readNationViewMetadata,
} from '../../../src/modules/entry-capture/nation-edit-views.ts';

const operationId = '00000000-0000-4000-8000-000000000001';
const target = { kind: 'source' as const, channelId: 'CAO', messageTs: '1.1', version: 2 };
const request = {
  operationId,
  target,
  configurationRevision: 1,
  eventInstanceId: 30,
  entryVersion: 0,
  factFingerprint: 'a'.repeat(64),
  weatherFingerprint: 'b'.repeat(64),
  temperatureF: -0.5,
};

test('Nation input is prefilled for explicit corrections and private metadata is actor-bound, bounded and expiring', () => {
  const view = nationTemperatureView('UONE', target, 'AO <example>', '2026-12-02', 1000, 20.5);
  assert.match(JSON.stringify(view), /initial_value.*20.5/);
  assert.match(JSON.stringify(view), /AO &lt;example&gt;/);
  assert.equal(view.notify_on_close, true);
  assert.equal(view.close?.text, 'Cancel');
  assert.ok((view.private_metadata?.length ?? 10000) < 3000);
  assert.ok(view.submit?.text);
  assert.equal(
    readNationViewMetadata(String(view.private_metadata), 'UONE', 2000).phase,
    'temperature',
  );
  assert.throws(
    () => readNationViewMetadata(String(view.private_metadata), 'UOTHER', 2000),
    /EXPIRED/,
  );
  assert.throws(
    () => readNationViewMetadata(String(view.private_metadata), 'UONE', 2_000_000),
    /EXPIRED/,
  );
  assert.throws(() => readNationViewMetadata('{}', 'UONE', 0));
});
test('every search stage has a submit button because Slack input blocks require it, and generation changes reset dependent fields', () => {
  const base = {
    phase: 'search' as const,
    generation: 0,
    actorUserId: 'UONE',
    expiresAt: 9999999,
    entryId: operationId,
    entryVersion: 1,
    channelId: 'CAO',
    messageTs: '1.1',
    localDate: '2026-12-02',
  };
  for (const fields of [
    {},
    { regionId: 10, regionName: 'Region' },
    { regionId: 10, regionName: 'Region', aoId: 20, aoName: 'AO' },
  ]) {
    const view = nationSearchView({ ...base, ...fields });
    assert.ok(view.submit?.text);
    assert.ok(view.blocks.some((b) => b.type === 'input'));
    assert.ok(view.blocks.length <= 100);
    assert.ok((view.private_metadata?.length ?? 10000) < 3000);
  }
  const a = nationSearchView({ ...base, regionId: 10, aoId: 20 }),
    b = nationSearchView({ ...base, regionId: 10, aoId: 20, generation: 1 });
  assert.notDeepEqual(
    a.blocks.filter((x) => x.type === 'input').map((x) => x.block_id),
    b.blocks.filter((x) => x.type === 'input').map((x) => x.block_id),
  );
});
test('impact preview shows exact/rounded values, current channel and retained prior facts without exceeding section limits', () => {
  const preview = {
    request,
    workout: {
      base: {
        aoName: 'AO',
        localDate: '2026-12-02',
        localStartTime: '05:30',
        timezone: 'UTC',
        source: { channelId: 'CAO' },
        destinationChannelId: 'CDR',
      },
      weather: { status: 'available', temperatureF: 20.5 },
    },
    impact: {
      temperatureF: -0.5,
      scoringTemperatureF: -1,
      paxUserIds: Array.from({ length: 1000 }, (_, i) => `U${i}`),
      pointsPerPax: 5,
      before: {
        temperatureF: 20,
        paxUserIds: ['UOLD'],
        pointsPerPax: 2,
        workoutReference: { localDate: '2026-12-01', localStartTime: '06:30', timezone: 'UTC' },
      },
    },
  };
  const view = nationConfirmationView('UONE', preview as never, 1000),
    text = JSON.stringify(view);
  assert.match(text, /-0.5°F.*scored as -1°F/);
  assert.match(text, /1000 total/);
  assert.match(text, /2026-12-01 06:30/);
  assert.match(text, /<#CDR>/);
  assert.match(text, /adds or corrects/);
  for (const block of view.blocks)
    if (block.type === 'section' && 'text' in block)
      assert.ok(String((block.text as { text: string }).text).length <= 3000);
  const noChange = nationConfirmationView(
    'UONE',
    {
      ...preview,
      request: { ...request, temperatureF: undefined },
      impact: { ...preview.impact, before: null, paxUserIds: [] },
    } as never,
    1000,
  );
  assert.match(JSON.stringify(noChange), /no weather write is needed/);
  assert.match(JSON.stringify(noChange), /no new competition credit/);
});
test('result views distinguish confirmed, pending and unknown writes and never offer a blind second write', () => {
  for (const status of ['pending', 'processing', 'succeeded', 'review', 'uncertain'] as const) {
    const row = {
      ...request,
      status,
      remoteStarted: true,
      remoteComplete: status === 'succeeded' || status === 'review',
      resultCode:
        status === 'review' ? 'NATION_SAVED_LOCAL_PENDING:SEASON_LOCKED' : 'NATION_WRITE_UNCERTAIN',
    };
    const view = nationOperationView(
        'UONE',
        row as never,
        status === 'succeeded' ? 'slack://entry' : undefined,
        1000,
      ),
      text = JSON.stringify(view);
    if (status === 'succeeded') {
      assert.match(text, /Saved to Nation and Yeti/);
      assert.equal(view.close?.text, 'Done');
    }
    if (status === 'uncertain') {
      assert.match(text, /Check Nation result/);
      assert.doesNotMatch(text, /Review again/);
    }
    if (status === 'review') assert.match(text, /Existing points remain intact/);
    if (status === 'pending') assert.match(text, /\/yeti nation/);
  }
  for (const code of [
    'NATION_WRITE_REJECTED',
    'NATION_WRITE_IN_PROGRESS',
    'NATION_WEATHER_CHANGED',
    'NATION_WEATHER_ALREADY_PRESENT',
    'NATION_WEATHER_REQUIRED',
    'NATION_EDITOR_EXPIRED',
    'NATION_PERMISSION_DENIED',
    'SEASON_LOCKED',
    'NO_LOCAL_ATTENDEES',
    'NATION_INSTANCE_ALREADY_LINKED',
  ])
    assert.ok(nationEditError(code).length > 20);
  assert.doesNotMatch(nationEditError('private token xoxb-secret'), /secret|xoxb/);
});
