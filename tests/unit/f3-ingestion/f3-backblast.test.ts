import assert from 'node:assert/strict';
import test from 'node:test';
import { createF3BackblastReader } from '../../../src/modules/f3-ingestion/f3-backblast.ts';

const input = { regionId: 10, aoId: 20, localDate: '2026-12-01', channelId: 'CAO' };
const row = { id: 30, orgId: 20, startDate: input.localDate, startTime: '0530' };
const detail = {
  ...row,
  isActive: true,
  isPrivate: false,
  backblastTs: 1796200000,
  org: { id: 20, parentId: 10 },
  paxCount: 2,
  fngCount: 1,
  slackChannels: { backblast: { channelId: 'CAO' } },
};
const attendee = (userId: number, type: string) => ({
  userId,
  eventInstanceId: 30,
  isPlanned: false,
  user: { id: userId, f3Name: `Pax ${userId}` },
  attendanceTypes: [{ type }],
});
function fixture(
  options: { rows?: unknown[]; detail?: unknown; attendance?: unknown[]; fail?: boolean } = {},
) {
  const calls: string[] = [];
  const api = {
    async get(path: string, query?: Record<string, string>, authenticated?: boolean) {
      calls.push(path);
      assert.equal(authenticated, true);
      if (options.fail) throw new Error('private server response');
      if (path === '/v1/event-instance') {
        assert.equal(query?.regionOrgId, '10');
        assert.equal(query?.aoOrgId, '20');
        assert.equal(query?.startDateTo, input.localDate);
        const rows = options.rows ?? [row];
        return { eventInstances: rows, totalCount: rows.length };
      }
      if (path.includes('/attendance/')) {
        assert.equal(query?.isPlanned, 'false');
        return {
          attendance: options.attendance ?? [
            attendee(1, 'PAX'),
            attendee(2, 'Q'),
            attendee(2, 'PAX'),
          ],
        };
      }
      return options.detail ?? detail;
    },
  };
  return { calls, reader: createF3BackblastReader(api, () => new Date('2026-12-02T12:00:00Z')) };
}
test('official Backblast reads use scoped actual attendance, preserve Q and external identities without awarding credit', async () => {
  const f = fixture();
  const result = await f.reader.read(input);
  assert.equal(result.status, 'candidate');
  if (result.status !== 'candidate') throw new Error('Expected candidate');
  assert.equal(result.localStartTime, '05:30');
  assert.equal(result.eventInstanceId, 30);
  assert.equal(result.backblastMessageTs, Number(detail.backblastTs).toFixed(6));
  assert.deepEqual(result.attendees, [
    { f3UserId: 1, label: 'Pax 1', isQ: false },
    { f3UserId: 2, label: 'Pax 2', isQ: true },
  ]);
  assert.equal(result.fetchedAt.toISOString(), '2026-12-02T12:00:00.000Z');
  assert.match(result.warnings.join(' '), /identity linking is deferred/);
  assert.match(result.warnings.join(' '), /FNGs/);
  const exact = fixture();
  await exact.reader.read({ ...input, eventInstanceId: 30 });
  assert.equal(exact.calls.includes('/v1/event-instance'), false);
});
test('ambiguity, foreign source data, missing Backblast, planned attendance and failures require explicit review', async () => {
  for (const [options, reason] of [
    [{ rows: [] }, 'NOT_FOUND'],
    [{ rows: [row, { ...row, id: 31 }] }, 'AMBIGUOUS'],
    [{ rows: [{ ...row, orgId: 99 }] }, 'SOURCE_MISMATCH'],
    [{ detail: { ...detail, org: { id: 20, parentId: 99 } } }, 'SOURCE_MISMATCH'],
    [{ detail: { ...detail, slackChannels: {} } }, 'SOURCE_MISMATCH'],
    [{ detail: { ...detail, backblastTs: null } }, 'NOT_BACKBLAST'],
    [{ detail: { ...detail, isPrivate: true } }, 'NOT_BACKBLAST'],
    [{ attendance: [{ ...attendee(1, 'HC'), isPlanned: true }] }, 'SOURCE_MISMATCH'],
    [{ attendance: [{ ...attendee(1, 'PAX'), eventInstanceId: 99 }] }, 'SOURCE_MISMATCH'],
    [{ detail: {} }, 'API_UNAVAILABLE'],
    [{ fail: true }, 'API_UNAVAILABLE'],
  ] as const)
    assert.deepEqual(await fixture(options).reader.read(input), { status: 'review', reason });
  assert.deepEqual(
    await fixture().reader.read({ ...input, eventInstanceId: 30, localStartTime: '06:30' }),
    { status: 'review', reason: 'SOURCE_MISMATCH' },
  );
  assert.deepEqual(await fixture().reader.read({ ...input, localStartTime: '06:30' }), {
    status: 'review',
    reason: 'NOT_FOUND',
  });
  const result = await fixture({
    attendance: [attendee(1, 'HC'), attendee(2, 'Co-Q')],
  }).reader.read(input);
  assert.equal(result.status, 'candidate');
  if (result.status === 'candidate') {
    assert.equal(result.attendees.length, 1);
    assert.equal(result.attendees[0].isQ, true);
    assert.match(result.warnings.join(' '), /count differs/);
  }
});

const captured = {
  status: 'captured',
  source: 'nws',
  observed_at: '2026-12-01T10:30:00Z',
  temperature_f: 32,
  feels_like_f: 18,
};

test('scoped Backblast weather preserves actual air temperature and observation provenance only', async () => {
  for (const source of ['nws', 'open-meteo']) {
    for (const [temperatureF, scoringTemperatureF] of [
      [-40, -40],
      [-20.5, -21],
      [-0.5, -1],
      [-0.1, 0],
      [0, 0],
      [20.6, 21],
      [32, 32],
      [32.5, 33],
      [120, 120],
    ]) {
      const result = await fixture({
        detail: {
          ...detail,
          meta: { weather: { ...captured, source, temperature_f: temperatureF } },
        },
      }).reader.read({ ...input, eventInstanceId: 30 });
      assert.equal(result.status, 'candidate');
      if (result.status !== 'candidate') throw new Error('Expected candidate');
      assert.deepEqual(result.weather, {
        status: 'available',
        temperatureF,
        scoringTemperatureF,
        roundingRule: 'nearest-integer-half-away-from-zero-v1',
        source,
        observedAt: captured.observed_at,
      });
      assert.equal(result.attendees.length, 2);
    }
  }
});

test('weather requiring review never substitutes feels-like, clamps or leaks raw data or discards attendance', async () => {
  for (const [meta, reason] of [
    [undefined, 'MISSING'],
    [null, 'MISSING'],
    [{}, 'MISSING'],
    [{ weather: null }, 'MISSING'],
    [{ weather: { status: 'unavailable' } }, 'UNAVAILABLE'],
    ['private malformed metadata', 'INVALID'],
    [[], 'INVALID'],
    [{ weather: 'private malformed weather' }, 'INVALID'],
    [{ weather: [] }, 'INVALID'],
    [{ weather: {} }, 'INVALID'],
    [{ weather: { ...captured, status: 'unknown' } }, 'INVALID'],
    [{ weather: { ...captured, source: 'unknown' } }, 'INVALID'],
    [{ weather: { ...captured, observed_at: 'yesterday' } }, 'INVALID'],
    [{ weather: { ...captured, observed_at: '2026-02-30T10:30:00Z' } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: undefined } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: '32' } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: null } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: Number.NaN } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: Number.POSITIVE_INFINITY } }, 'INVALID'],
    [{ weather: { ...captured, temperature_f: -40.1 } }, 'OUT_OF_RANGE'],
    [{ weather: { ...captured, temperature_f: -41 } }, 'OUT_OF_RANGE'],
    [{ weather: { ...captured, temperature_f: 121 } }, 'OUT_OF_RANGE'],
  ] as const) {
    const result = await fixture({ detail: { ...detail, meta } }).reader.read(input);
    assert.equal(result.status, 'candidate');
    if (result.status !== 'candidate') throw new Error('Expected candidate');
    assert.deepEqual(result.weather, { status: 'review', reason });
    assert.equal(result.attendees.length, 2);
  }
});

test('captured weather never bypasses instance scope, Backblast evidence or actual-attendance checks', async () => {
  for (const [changes, reason] of [
    [{ org: { id: 20, parentId: 99 } }, 'SOURCE_MISMATCH'],
    [{ slackChannels: {} }, 'SOURCE_MISMATCH'],
    [{ backblastTs: null }, 'NOT_BACKBLAST'],
    [{ isPrivate: true }, 'NOT_BACKBLAST'],
    [{ isActive: false }, 'NOT_BACKBLAST'],
  ] as const) {
    const result = await fixture({
      detail: { ...detail, ...changes, meta: { weather: captured } },
    }).reader.read(input);
    assert.deepEqual(result, { status: 'review', reason });
  }
  assert.deepEqual(
    await fixture({
      detail: { ...detail, meta: { weather: captured } },
      attendance: [{ ...attendee(1, 'PAX'), eventInstanceId: 99 }],
    }).reader.read(input),
    { status: 'review', reason: 'SOURCE_MISMATCH' },
  );
});

test('automatic reads prove exact original or downrange source and expose official coordinate context', async () => {
  const enriched = {
    ...detail,
    backblastTs: 1796200000.000001,
    org: { ...detail.org, name: 'Test AO' },
    location: { latitude: 32.78, longitude: -79.93 },
    meta: {
      weather: captured,
      downrange_posts: [{ team_id: 'THOME', channel: 'CDR', ts: '1796200001.000001' }],
    },
  };
  const reader = fixture({ detail: enriched }).reader;
  const local = await reader.read({
    ...input,
    eventInstanceId: 30,
    source: { teamId: 'THOME', channelId: 'CAO', messageTs: '1796200000.000001', downrange: false },
  });
  assert.equal(local.status, 'candidate');
  if (local.status === 'candidate') {
    assert.deepEqual(local.coordinates, { latitude: 32.78, longitude: -79.93 });
    assert.equal(local.aoName, 'Test AO');
  }
  assert.deepEqual(
    await reader.read({
      ...input,
      eventInstanceId: 30,
      source: {
        teamId: 'THOME',
        channelId: 'CAO',
        messageTs: '1796200000.000002',
        downrange: false,
      },
    }),
    { status: 'review', reason: 'SOURCE_MISMATCH' },
  );
  assert.equal(
    (
      await reader.read({
        ...input,
        channelId: 'CDR',
        eventInstanceId: 30,
        source: {
          teamId: 'THOME',
          channelId: 'CDR',
          messageTs: '1796200001.000001',
          downrange: true,
        },
      })
    ).status,
    'candidate',
  );
  assert.deepEqual(
    await reader.read({
      ...input,
      channelId: 'CDR',
      eventInstanceId: 30,
      source: {
        teamId: 'TFOREIGN',
        channelId: 'CDR',
        messageTs: '1796200001.000001',
        downrange: true,
      },
    }),
    { status: 'review', reason: 'SOURCE_MISMATCH' },
  );
});

test('F3 Nation App manual weather retains honest entry provenance without an invented observation time', async () => {
  const manual = {
    status: 'captured',
    source: 'manual',
    temperature_f: 20.5,
    entered_at: '2026-12-02T12:00:00Z',
    entered_by: { nationUserId: 1, teamId: 'TONE', userId: 'UPAX' },
    operation_id: '00000000-0000-4000-8000-000000000001',
  };
  const f = fixture({ detail: { ...detail, meta: { weather: manual } } });
  const result = await f.reader.read(input);
  assert.equal(result.status, 'candidate');
  if (result.status !== 'candidate' || result.weather.status !== 'available')
    assert.fail('manual weather must be usable');
  assert.equal(result.weather.source, 'manual');
  assert.equal(result.weather.temperatureF, 20.5);
  assert.equal(result.weather.scoringTemperatureF, 21);
  assert.deepEqual(result.weather.manualWeather, manual);
  assert.equal(result.weather.observedAt, undefined);
});
