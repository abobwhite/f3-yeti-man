import assert from 'node:assert/strict';
import test from 'node:test';
import {
  nationConfirmationView,
  nationEditError,
  nationInlineErrorView,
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

test('F3 Nation App input is prefilled for explicit corrections and private metadata is actor-bound, bounded and expiring', () => {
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
  assert.match(text, /12-01-2026 06:30/);
  assert.match(text, /<#CDR>/);
  assert.match(text, /updates this temperature/);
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
  assert.match(JSON.stringify(noChange), /temperature will stay unchanged/);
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
      assert.match(text, /Saved/);
      assert.equal(view.close?.text, 'Done');
    }
    if (status === 'uncertain') {
      assert.match(text, /Retry confirmation/);
      assert.doesNotMatch(text, /Review again/);
    }
    if (status === 'review') assert.match(text, /Existing points remain intact/);
    if (status === 'pending') assert.match(text, /Saving to the F3 Nation App/);
  }
  for (const code of [
    'NATION_WRITE_REJECTED',
    'NATION_WRITE_IN_PROGRESS',
    'NATION_WEATHER_CHANGED',
    'NATION_WEATHER_ALREADY_PRESENT',
    'NATION_WEATHER_REQUIRED',
    'NATION_EDITOR_EXPIRED',
    'NATION_LOCAL_MEMBER_REQUIRED',
    'SEASON_LOCKED',
    'NO_LOCAL_ATTENDEES',
    'NATION_INSTANCE_ALREADY_LINKED',
  ])
    assert.ok(nationEditError(code).length > 20);
  assert.doesNotMatch(nationEditError('private token xoxb-secret'), /secret|xoxb/);
});

test('F3 Nation App weather errors identify the failed step without mislabeling API or identity failures as personal permission denials', () => {
  const cases = [
    ['NATION_ACTOR_NOT_LINKED', /Slack account.*not linked.*F3 Nation App/i],
    ['NATION_IDENTITY_LOOKUP_FAILED', /look up.*F3 Nation App identity.*try again/i],
    ['NATION_IDENTITY_LOOKUP_DENIED', /API key.*identity/i],
    ['NATION_ACTOR_CHANGED', /identity link changed/i],
    ['NATION_IDENTITY_INVALID_RESPONSE', /unexpected.*identity.*response/i],
    ['NATION_WRITE_AUTHORIZATION_DENIED', /F3 Nation App.*denied.*API key.*AO/i],
    ['F3_API_WRITE_UNAUTHORIZED', /API key.*not configured/i],
    ['F3_API_RATE_LIMITED', /rate limit.*try again/i],
    ['F3_API_UNAVAILABLE', /could not reach.*F3 Nation App.*try again/i],
    ['F3_API_INVALID_RESPONSE', /unexpected.*F3 Nation App.*response/i],
  ] as const;
  for (const [code, pattern] of cases) assert.match(nationEditError(code), pattern, code);
  for (const code of [
    'NATION_IDENTITY_LOOKUP_FAILED',
    'F3_API_UNAVAILABLE',
    'F3_API_RATE_LIMITED',
    'NATION_WRITE_AUTHORIZATION_DENIED',
  ])
    assert.doesNotMatch(nationEditError(code), /you need.*editor/i);
  assert.match(
    nationEditError('NATION_SAVED_LOCAL_PENDING:NATION_IDENTITY_LOOKUP_FAILED'),
    /F3 Nation App has the saved data.*look up.*F3 Nation App identity/s,
  );
});

test('whole-degree previews omit redundant scoring labels and user-facing terminology names the F3 Nation App', () => {
  const view = nationConfirmationView('UONE', {
    request,
    workout: {
      base: {
        aoName: 'AO',
        localDate: '2026-12-02',
        localStartTime: '05:30',
        timezone: 'UTC',
        source: { channelId: 'CAO' },
      },
      weather: { status: 'available', temperatureF: 25 },
    },
    impact: { temperatureF: 25, scoringTemperatureF: 25, pointsPerPax: 1, paxUserIds: [] },
  } as never);
  const text = JSON.stringify(view);
  assert.doesNotMatch(text, /scored as/);
  assert.match(text, /F3 Nation App/);
});

test('save result modals have no Check result step and keep safe retry controls inside failures', () => {
  for (const status of ['pending', 'processing', 'succeeded', 'review', 'uncertain'] as const) {
    const view = nationOperationView('UONE', {
      ...request,
      status,
      remoteStarted: status === 'uncertain',
      remoteComplete: false,
      resultCode: 'NATION_WRITE_UNCERTAIN',
    } as never);
    assert.doesNotMatch(JSON.stringify(view), /Check result|Check F3 Nation App result/);
    if (status === 'pending' || status === 'processing') assert.equal(view.submit, undefined);
    if (status === 'succeeded') assert.equal(view.close?.text, 'Done');
    if (status === 'review') assert.equal(view.submit?.text, 'Try save again');
    if (status === 'uncertain') assert.equal(view.submit?.text, 'Retry confirmation');
  }
});

test('attendance failures explain how to resolve old and new save results', () => {
  for (const resultCode of ['no-local-attendees', 'NO_LOCAL_ATTENDEES']) {
    const view = nationOperationView('UONE', {
      ...request,
      target: { kind: 'direct' },
      status: 'review',
      resultCode,
      remoteStarted: false,
      remoteComplete: true,
    } as never);
    assert.match(JSON.stringify(view.blocks), /No eligible workspace members/);
    assert.match(nationEditError(resultCode), /Check attendance and Slack account links/);
    assert.doesNotMatch(JSON.stringify(view), /Edit temperature|Try save again/);
    assert.equal(view.submit, undefined);
  }
});

test('Backblast search has no placeholder entry or invented message reference and offers a result channel', () => {
  const view = nationSearchView({
    phase: 'search',
    creation: true,
    generation: 0,
    actorUserId: 'UONE',
    expiresAt: 9999999,
    channelId: 'CDR',
    localDate: '2026-12-02',
  });
  const metadata = readNationViewMetadata(view.private_metadata ?? '', 'UONE', 1);
  assert.equal(metadata.phase, 'search');
  assert.ok(!('entryId' in metadata));
  assert.ok(!('messageTs' in metadata));
  assert.equal(
    view.blocks.some((b) => b.block_id === 'nation_date'),
    false,
  );
  const regionView = nationSearchView({ ...metadata, regionId: 10 });
  assert.equal(
    regionView.blocks.some((b) => b.block_id === 'nation_date'),
    false,
  );
  const aoView = nationSearchView({ ...metadata, regionId: 10, aoId: 20 });
  assert.deepEqual(
    aoView.blocks.filter((b) => b.type === 'input').map((b) => b.block_id),
    [
      'nation_region',
      'nation_ao_10_0',
      'nation_date',
      'nation_event_10_20_2026-12-02_0',
      'nation_destination',
    ],
  );
  assert.match(JSON.stringify(aoView.blocks.at(-1)), /Post Yeti Man entry to/);
  assert.match(JSON.stringify(view), /posted Backblast/i);
});

test('preview and save errors start with a red alert and preserve the workflow', () => {
  const search = nationSearchView({
    phase: 'search',
    actorUserId: 'UONE',
    generation: 1,
    creation: true,
    expiresAt: 9999999,
    channelId: 'CDR',
    regionId: 99,
    aoId: 88,
    localDate: '2026-12-02',
  });
  const previewFailure = nationInlineErrorView(search, 'ACTUAL_ATTENDANCE_INCOMPLETE');
  assert.equal(previewFailure.blocks[0].type, 'alert');
  assert.match(JSON.stringify(previewFailure.blocks[0]), /"level":"error"/);
  assert.match(JSON.stringify(previewFailure.blocks[0]), /attendance/i);
  assert.equal(previewFailure.private_metadata, search.private_metadata);
  assert.equal(previewFailure.submit?.text, 'Review workout');

  const saveFailure = nationOperationView('UONE', {
    ...request,
    status: 'review',
    remoteStarted: true,
    remoteComplete: true,
    resultCode: 'NATION_SAVED_LOCAL_PENDING:NATION_IDENTITY_LOOKUP_DENIED',
  } as never);
  assert.equal(saveFailure.blocks[0].type, 'alert');
  assert.match(JSON.stringify(saveFailure.blocks[0]), /"level":"error"/);
  assert.match(JSON.stringify(saveFailure), /F3 Nation App has the saved data.*API key.*identity/s);
  assert.equal(saveFailure.submit?.text, 'Try save again');
});
