import type { AutomationSource } from '../../src/modules/reporting/automation-render.ts';
import { automationInputSchema } from '../../src/modules/reporting/automation-rules.ts';
import { manualFixture } from './manual-entry.ts';

export function automatedReportFixture() {
  const f = manualFixture();
  const season = {
    _id: crypto.randomUUID(),
    seasonId: crypto.randomUUID(),
    selector: 'test',
    label: '2026–2027',
    startDate: '2026-11-01',
    endDate: '2027-02-28',
    timezone: 'UTC',
    locked: false,
    version: 1,
    mutationFence: 1,
    teamId: 'TONE',
    regionId: f.config.regionId,
    createdAt: f.now,
    updatedAt: f.now,
    createdBy: 'UADMIN',
    updatedBy: 'UADMIN',
  };
  const input = automationInputSchema.parse({
    name: 'Weekly results',
    seasonId: season.seasonId,
    channelId: 'CLOCAL',
    frequency: 'weekly',
    weekday: 1,
    localTime: '08:00',
    timezone: 'UTC',
    state: 'enabled',
    sections: [
      { type: 'leaderboard', details: [], rowLimit: 1 },
      { type: 'cold', aoId: f.aoId, details: ['days'], rowLimit: 20 },
      { type: 'aos', details: ['entries', 'attendanceCount'], rowLimit: 1 },
      { type: 'ao', aoId: f.aoId, details: ['attendanceCount'], rowLimit: 20 },
    ],
  });
  const facts = [
    {
      entryId: crypto.randomUUID(),
      aoId: f.aoId,
      localDate: '2026-11-23',
      localStartTime: '05:30',
      timezone: 'UTC',
      startAtUtc: f.now,
      temperatureF: 32,
      points: 1,
      userIds: ['UPAX', 'UPAX', 'UOTHER'],
    },
    {
      entryId: crypto.randomUUID(),
      aoId: f.aoId,
      localDate: '2026-11-23',
      localStartTime: '06:30',
      timezone: 'UTC',
      startAtUtc: f.now,
      temperatureF: 32,
      points: 1,
      userIds: ['UPAX'],
    },
    {
      entryId: crypto.randomUUID(),
      aoId: f.otherAoId,
      localDate: '2026-11-23',
      localStartTime: '06:30',
      timezone: 'UTC',
      startAtUtc: f.now,
      temperatureF: 33,
      points: 40,
      userIds: ['UOTHER'],
    },
  ];
  const source: AutomationSource = {
    readId: crypto.randomUUID(),
    expiresAt: new Date(),
    entryCount: 3,
    facts,
    rows: [],
    aos: f.config.aos,
    context: {
      regionName: 'Region',
      timezone: 'UTC',
      season,
      generatedAt: f.now,
      generationId: 'fixed',
      policies: [],
      pending: false,
    },
  };
  const row = {
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: f.config.regionId,
    input,
    version: 1,
    createdBy: 'UADMIN',
    updatedBy: 'UADMIN',
    createdAt: f.now,
    updatedAt: f.now,
    notBefore: f.now,
    nextCheckAt: f.now,
  };
  const draft = {
    _id: crypto.randomUUID(),
    ...row,
    automationId: row._id,
    expectedVersion: 1,
    version: 1,
    actorUserId: 'UADMIN',
    status: 'editing' as const,
    reviewed: false,
    expiresAt: new Date(),
  };
  return {
    f,
    season,
    source,
    input,
    row,
    draft,
    labels: new Map([
      ['UPAX', 'Toot'],
      ['UOTHER', 'Other'],
    ]),
  };
}
