import assert from 'node:assert/strict';
import test from 'node:test';
import { renderCompetitionReport } from '../../../src/modules/reporting/report-view.ts';
import type { CompetitionPage } from '../../../src/modules/reporting/reports.ts';
import { reportError } from '../../../src/modules/reporting/runtime.ts';
import { SeasonSelectionRequired } from '../../../src/modules/reporting/season-selector.ts';
import { reportShareMessage } from '../../../src/modules/reporting/share.ts';

const page: CompetitionPage = {
  pageId: 'page',
  reportId: 'report',
  query: { type: 'leaderboard' },
  context: {
    regionName: '<@UFAKE>',
    timezone: 'UTC',
    season: {
      seasonId: 's',
      selector: 'test',
      label: 'Test',
      startDate: '2026-01-01',
      endDate: '2026-12-31',
      locked: false,
      version: 1,
      mutationFence: 0,
    },
    generatedAt: new Date('2026-11-23T00:00Z'),
    generationId: 'legacy',
    policies: [],
    pending: false,
  },
  rows: [
    {
      id: 'UA',
      label: 'Same',
      points: 40,
      regionalPoints: 40,
      days: 1,
      attendanceCount: 1,
      cold: 1,
      rank: 1,
    },
  ],
  entryCount: 1,
  start: 1,
  end: 1,
  total: 1,
  shareable: true,
  channelId: 'CAO',
  next: 'next',
  previous: 'previous',
};
test('report layouts have safe fallback, private navigation, exact shared page context and no shared controls', () => {
  const privateView = renderCompetitionReport(page);
  assert.equal(privateView.blocks.length < 50, true);
  assert.ok(JSON.stringify(privateView.blocks).includes('yeti_report_share'));
  assert.ok(!privateView.text.includes('<@UFAKE>'));
  const shared = renderCompetitionReport(page, true);
  assert.ok(shared.text.includes('Shared snapshot'));
  assert.ok(!JSON.stringify(shared).includes('yeti_report_share'));
  assert.ok(shared.text.includes('Rows 1–1 of 1'));
  for (const type of ['aos', 'ao', 'cold', 'me'] as const) {
    const output = renderCompetitionReport({
      ...page,
      query: { type },
      personal: type === 'me' ? { ...page.rows[0], remaining: 0 } : undefined,
      aoTotal: 4,
      aoLabel: 'Test AO',
    });
    assert.ok(output.text.length > 0);
  }
  const empty = renderCompetitionReport({
    ...page,
    rows: [],
    start: 0,
    end: 0,
    total: 0,
    channelId: undefined,
    shareable: false,
    context: { ...page.context, pending: true, season: { ...page.context.season, locked: true } },
  });
  assert.match(empty.text, /No saved/);
  assert.match(empty.text, /Locked/);
  assert.match(empty.text, /Scoring update/);
  assert.ok(!JSON.stringify(empty).includes('yeti_report_share'));
});
test('errors expose guidance without provider details and share status never invites duplicate unknown posts', () => {
  for (const code of [
    'REPORT_AO_UNKNOWN',
    'REPORT_SEASON_UNKNOWN',
    'REPORT_COMMAND_INVALID',
    'READ_REFRESH_REQUIRED',
    'SCORING_UPDATE_IN_PROGRESS',
    'REPORT_TOO_LARGE',
    'secret token',
  ])
    assert.ok(!reportError(new Error(code)).includes('secret token'));
  assert.match(
    reportError(new SeasonSelectionRequired([{ selector: 'winter', label: 'Winter' }])),
    /season:winter/,
  );
  assert.match(reportError(new SeasonSelectionRequired([])), /admin/);
  for (const status of [
    'pending',
    'leased',
    'sending',
    'succeeded',
    'failed',
    'uncertain',
  ] as const)
    assert.ok(reportShareMessage(status));
  assert.match(reportShareMessage('uncertain'), /will not post again/);
});
