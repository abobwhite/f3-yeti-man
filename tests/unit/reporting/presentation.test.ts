import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderCompetitionReport,
  reportLocalTime,
} from '../../../src/modules/reporting/report-view.ts';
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
const content = (p: CompetitionPage, shared = false) =>
  renderCompetitionReport(p, shared)
    .blocks.filter((b) => b.type === 'section')
    .map((b) => b.text?.text ?? '')
    .join('\n');
test('AO-scoped private expansion preserves the required AO and regional point comparison', () => {
  const text = content({
    ...page,
    aoTotal: 12,
    aoLabel: 'AO',
    query: { type: 'leaderboard', aoSelector: 'ao' },
    rows: [{ ...page.rows[0], points: 1, regionalPoints: 40 }],
  });
  assert.match(text, /AO total\*: 12 points/);
  assert.match(text, /1 AO point · 40 total points/);
});
test('reports are brief, mention PAX, use local time and hide implementation IDs and patch language', () => {
  const p = {
    ...page,
    context: {
      ...page.context,
      regionName: 'St. Charles',
      timezone: 'America/Chicago',
      season: { ...page.context.season, label: '2026–2027' },
      generatedAt: new Date('2026-12-10T01:06:00Z'),
    },
  };
  const text = content(p);
  assert.match(text, /\*Yeti Man Leaderboard - St. Charles\*/);
  assert.match(text, /1\. <@UA> · 40 points :white_check_mark:/);
  assert.match(text, /\*Season\*: 2026 - 2027/);
  assert.match(text, /\*As of\*: 12-09-2026 19:06 America\/Chicago/);
  for (const phrase of [
    'Scoring',
    'revision',
    'season:test',
    'regional patch',
    'Shared snapshot',
    '(UA)',
    'Entry UA',
    'legacy',
  ])
    assert.ok(!text.includes(phrase));
  assert.ok(
    !content({ ...page, rows: [{ ...page.rows[0], points: 39 }] }).includes(':white_check_mark:'),
  );
  assert.ok(!renderCompetitionReport(p).text.includes('UA'));
  assert.ok(!JSON.stringify(renderCompetitionReport(p, true)).includes('yeti_report_share'));
  assert.ok(
    !content({ ...page, context: { ...page.context, regionName: '<@UFAKE>' } }).includes(
      '<@UFAKE>',
    ),
  );
});
test('footers link only the other report commands; completion checks appear only on points and personal results', () => {
  for (const type of ['leaderboard', 'aos', 'ao', 'cold', 'me'] as const) {
    const p = {
      ...page,
      query: { type },
      personal: type === 'me' ? { ...page.rows[0], remaining: 0 } : undefined,
      aoTotal: type === 'ao' ? 4 : undefined,
      aoLabel: type === 'ao' ? 'Test AO' : undefined,
    };
    const text = content(p);
    const footer = text.split('To see more Yeti Man results, run:')[1];
    assert.ok(footer);
    const command = type === 'ao' ? '/yeti ao &lt;ao name&gt;' : `/yeti ${type}`;
    assert.ok(!footer.includes(`\`${command}\``));
    assert.equal(text.includes(':white_check_mark:'), type === 'leaderboard' || type === 'me');
  }
  const personal = {
    ...page,
    query: { type: 'me' as const },
    showAll: 'all',
    personal: { ...page.rows[0], remaining: 0 },
  };
  assert.ok(!content(personal).includes('Entry history'));
  assert.ok(JSON.stringify(renderCompetitionReport(personal)).includes('Show entries'));
  assert.match(content({ ...personal, expanded: true }), /Same/);
  assert.ok(!content({ ...personal, expanded: true }).includes('Entry UA'));
});
test('Show All has no leaderboard paging; all rows fit into bounded Slack sections', () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({
    ...page.rows[0],
    id: `U${i}`,
    rank: i + 1,
  }));
  const top = { ...page, rows: rows.slice(0, 20), total: 500, showAll: 'all' };
  assert.ok(JSON.stringify(renderCompetitionReport(top)).includes('Show All'));
  assert.ok(!JSON.stringify(renderCompetitionReport(top)).includes('yeti_report_page'));
  const full = { ...page, rows, total: 500, end: 500, expanded: true };
  const result = renderCompetitionReport(full);
  assert.ok(content(full).includes('<@U499>'));
  assert.ok(result.blocks.length <= 50);
  for (const b of result.blocks)
    if (b.type === 'section') assert.ok((b.text?.text.length ?? 0) <= 3000);
  assert.throws(
    () =>
      renderCompetitionReport({
        ...full,
        rows: Array.from({ length: 10000 }, (_, i) => ({ ...rows[0], id: `U${i}`, rank: i + 1 })),
        total: 10000,
      }),
    /REPORT_TOO_LARGE/,
  );
  const aos = { ...full, query: { type: 'aos' as const } };
  assert.ok(!JSON.stringify(renderCompetitionReport(aos)).includes('Show All'));
  const empty = content({
    ...page,
    rows: [],
    total: 0,
    context: { ...page.context, pending: true },
  });
  assert.match(empty, /No scores yet/);
  assert.match(empty, /Scoring update/);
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

test('As of uses the configured timezone including daylight saving and date rollover', () => {
  assert.equal(
    reportLocalTime(new Date('2026-07-10T01:06:00Z'), 'America/Chicago'),
    '07-09-2026 20:06 America/Chicago',
  );
  assert.equal(reportLocalTime(new Date('2026-12-10T00:00:00Z'), 'UTC'), '12-10-2026 00:00 UTC');
});

test('shared Top 20 exposes only Show All, while full and AO shared results have no report controls', () => {
  const top = { ...page, total: 30, showAll: 'all' };
  const result = renderCompetitionReport(top, true, 'public-token');
  assert.ok(JSON.stringify(result).includes('yeti_report_public_expand'));
  assert.ok(!JSON.stringify(result).includes('yeti_report_share'));
  assert.ok(
    !JSON.stringify(
      renderCompetitionReport({ ...top, query: { type: 'aos' } }, true, 'public-token'),
    ).includes('yeti_report_public_expand'),
  );
});

test('all point reports use singular counts, including AO and total qualifiers', () => {
  for (const type of ['leaderboard', 'aos', 'ao', 'cold', 'me'] as const) {
    const p = {
      ...page,
      query: { type },
      rows: [{ ...page.rows[0], points: 1, regionalPoints: 1 }],
      aoTotal: 1,
      ...(type === 'me' ? { personal: { ...page.rows[0], points: 1, remaining: 39 } } : {}),
    };
    const result = renderCompetitionReport(p);
    assert.doesNotMatch(JSON.stringify(result), /1 (?:AO |total )?points\b/);
    assert.match(JSON.stringify(result), /1 (?:AO |total )?point\b/);
  }
});

test('a season target can remove or award the completion check for the same points', () => {
  for (const completionThreshold of [35, 45]) {
    const context = { ...page.context, season: { ...page.context.season, completionThreshold } };
    assert.equal(
      content({ ...page, context }).includes(':white_check_mark:'),
      completionThreshold === 35,
    );
    const personal = { ...page.rows[0], remaining: Math.max(0, completionThreshold - 40) };
    const text = content({ ...page, context, query: { type: 'me' }, personal });
    assert.equal(text.includes(':white_check_mark:'), completionThreshold === 35);
    assert.equal(text.includes('5 points to go'), completionThreshold === 45);
  }
});
