import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceTimezone } from '../../../src/modules/f3-ingestion/official-source.ts';

test('only official coordinates or the confirmed local competition timezone determine event timezone', () => {
  assert.equal(
    sourceTimezone({ coordinates: { latitude: 32.78, longitude: -79.93 } }, true, 'UTC'),
    'America/New_York',
  );
  assert.equal(sourceTimezone({}, true, 'America/Chicago'), 'America/Chicago');
  assert.throws(() => sourceTimezone({}, false, 'UTC'), /TIMEZONE/);
  assert.throws(
    () =>
      sourceTimezone({ coordinates: { latitude: 0, longitude: 0 } }, false, 'UTC', () => [
        'UTC',
        'Europe/London',
      ]),
    /TIMEZONE/,
  );
});

import { createOfficialSource } from '../../../src/modules/f3-ingestion/official-source.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

test('foreign candidate names never authorize credit without an exact persisted downrange cross-post tuple', async () => {
  const f = manualFixture(),
    config = { ...f.config, f3NationRegionId: 99, downrangeChannelId: 'CDR' };
  const row = {
    _id: 'source',
    teamId: 'TONE',
    regionId: f.config.regionId,
    channelId: 'CDR',
    messageTs: '1796200000.000001',
    order: '00001796200000000001',
    deleted: false,
    configurationRevision: 1,
    version: 1,
    status: 'leased' as const,
    nextAt: new Date(),
    attempts: 1,
  };
  let proof = true,
    multiple = false,
    coordinates = true,
    count = 1,
    reads = 0;
  const api = {
    async get(path: string) {
      if (path === '/v1/event-instance')
        return {
          eventInstances: [
            { id: 30, orgId: 20, startDate: '2026-12-01' },
            { id: 31, orgId: 20, startDate: '2026-12-01' },
          ],
          totalCount: 2,
        };
      if (path.includes('/attendance/'))
        return {
          attendance: [
            {
              userId: 1,
              eventInstanceId: Number(path.split('/').at(-1)),
              isPlanned: false,
              user: { id: 1, f3Name: 'Pax' },
              attendanceTypes: [{ type: 'PAX' }],
            },
          ],
        };
      const id = Number(path.split('/').at(-1));
      reads++;
      return {
        id,
        orgId: 20,
        startDate: '2026-12-01',
        startTime: '0530',
        isActive: true,
        isPrivate: false,
        backblastTs: 1796190000,
        org: { id: 20, parentId: 10, name: 'Foreign AO' },
        paxCount: count,
        fngCount: 0,
        ...(coordinates ? { location: { latitude: 32.78, longitude: -79.93 } } : {}),
        slackChannels: { backblast: { channelId: 'CORIGINAL' } },
        meta: {
          weather: {
            status: 'captured',
            source: 'nws',
            temperature_f: 20,
            observed_at: '2026-12-01T10:30:00Z',
          },
          downrange_posts:
            proof && (id === 30 || multiple)
              ? [{ team_id: 'TONE', channel: 'CDR', ts: row.messageTs }]
              : [],
        },
      };
    },
  };
  const directory = {
    async searchRegions() {
      return [{ id: 10, name: 'Foreign' }];
    },
    async region() {
      return { id: 10, name: 'Foreign', aos: [{ id: 20, name: 'Foreign AO', schedule: {} }] };
    },
  };
  const source = createOfficialSource(api, directory);
  const parsed = { localDate: '2026-12-01', regionLabel: 'Foreign', aoLabel: 'Foreign AO' };
  let begun = 0;
  const result = await source.resolve(config, row, parsed, async (id) => {
    begun++;
    assert.equal(id, 30);
    return 'read-token';
  });
  assert.equal(result.aoId, 20);
  assert.equal(result.read, 'read-token');
  assert.equal(result.timezone, 'America/New_York');
  assert.equal(reads, 3);
  assert.equal(begun, 1);
  proof = false;
  await assert.rejects(
    () =>
      source.resolve(config, row, parsed, async () => {
        throw new Error('must not begin');
      }),
    /OFFICIAL_EVENT_REVIEW/,
  );
  proof = true;
  multiple = true;
  await assert.rejects(
    () => source.resolve(config, row, parsed, async () => ''),
    /OFFICIAL_EVENT_REVIEW/,
  );
  multiple = false;
  coordinates = false;
  await assert.rejects(
    () => source.resolve(config, row, parsed, async () => ''),
    /EVENT_TIMEZONE_UNAVAILABLE/,
  );
  coordinates = true;
  count = 2;
  await assert.rejects(
    () => source.resolve(config, row, parsed, async () => ''),
    /ACTUAL_ATTENDANCE_INCOMPLETE/,
  );
  await assert.rejects(
    () => source.resolve({ ...config, downrangeChannelId: null }, row, parsed, async () => ''),
    /SOURCE_CONFIGURATION_CHANGED/,
  );
});
