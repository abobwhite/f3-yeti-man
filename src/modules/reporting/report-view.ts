import type { KnownBlock } from '@slack/types';
import { type ReportType, reportDefinitions } from './competition.ts';
import type { CompetitionPage } from './reports.ts';

const commands: Record<ReportType, string> = {
  leaderboard: '`/yeti leaderboard` - leaderboard based on points',
  me: '`/yeti me` - personal score',
  aos: '`/yeti aos` - leaderboard based on points at AOs',
  ao: '`/yeti ao &lt;ao name&gt;` - leaders for a specific AO',
  cold: '`/yeti cold` - leaderboard for most entries at or below freezing',
};
const slackText = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function reportLocalTime(date: Date, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value;
  return `${get('month')}-${get('day')}-${get('year')} ${get('hour')}:${get('minute')} ${timezone}`;
}
export function renderCompetitionReport(p: CompetitionPage, shared = false, sharedExpand?: string) {
  const blocks: KnownBlock[] = [];
  const fallback: string[] = [];
  function section(text: string, accessible = text) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } });
    fallback.push(accessible);
  }
  const mention = (id: string) => (/^[A-Z][A-Z0-9]+$/.test(id) ? `<@${id}>` : 'PAX');
  const check = (points: number) => (points >= 40 ? ' :white_check_mark:' : '');
  const aoLabel = (label: string, id: string) => slackText(label === id ? 'Former AO' : label);
  const title = `${reportDefinitions[p.query.type].title} - ${slackText(p.context.regionName)}${p.aoLabel ? ` - ${slackText(p.aoLabel)}` : ''}`;
  section(`*${title}*`);
  if (p.context.pending)
    section(
      '_Scoring update in progress. Showing the last complete scores; refresh before sharing._',
    );
  if (p.personal)
    section(
      `${mention(p.personal.id)} · ${p.personal.points} points${check(p.personal.points)}`,
      `${slackText(p.personal.label === p.personal.id ? 'Your score' : p.personal.label)} · ${p.personal.points} points${p.personal.points >= 40 ? ' ✅' : ''}`,
    );
  if (p.aoTotal !== undefined) section(`*AO total*: ${p.aoTotal} points`);
  if (p.query.type !== 'me' && p.total > 20 && p.query.type !== 'aos')
    section(p.expanded ? `_All ${p.total} PAX_` : `_Top 20 of ${p.total} PAX_`);
  if (p.query.type === 'me' && p.expanded)
    section(`*Entry history* · ${p.start}–${p.end} of ${p.total}`);
  let lines: string[] = [],
    plainLines: string[] = [];
  const flush = () => {
    if (lines.length) {
      section(lines.join('\n'), plainLines.join('\n'));
      lines = [];
      plainLines = [];
    }
  };
  const shownRows = p.query.type === 'me' && !p.expanded ? [] : p.rows;
  for (const row of shownRows) {
    let line: string;
    let plain: string;
    if (p.query.type === 'me') {
      const label = aoLabel(row.label, row.id);
      line = `${label} · ${slackText(row.detail ?? '')} · ${row.points} points${row.url ? ` · <${slackText(row.url)}|View entry>` : ''}`;
      plain = `${label} · ${slackText(row.detail ?? '')} · ${row.points} points`;
    } else if (p.query.type === 'aos') {
      line = `${row.rank}. ${aoLabel(row.label, row.id)} · ${row.points} points`;
      plain = line;
    } else {
      const score =
        p.query.type === 'cold'
          ? `${row.cold} entries at ≤32°F${p.aoTotal !== undefined ? ` · ${row.points} AO points · ${row.regionalPoints} total points` : ''}`
          : p.query.type === 'ao'
            ? `${row.points} AO points · ${row.regionalPoints} total points`
            : `${row.points} points${check(row.points)}`;
      line = `${row.rank}. ${mention(row.id)} · ${score}`;
      plain = `${row.rank}. ${slackText(row.label === row.id ? 'PAX' : row.label)} · ${score.replaceAll(':white_check_mark:', '✅')}`;
    }
    if (lines.join('\n').length + line.length + 1 > 2800) flush();
    if (line.length > 2800) throw new Error('REPORT_TOO_LARGE');
    lines.push(line);
    plainLines.push(plain);
  }
  flush();
  if (p.query.type !== 'me' && !p.rows.length) section('No scores yet.');
  section(
    `*Season*: ${slackText(p.context.season.label.replace(/[–—]/g, ' - '))}\n*As of*: ${reportLocalTime(p.context.generatedAt, p.context.timezone)}`,
  );
  section(
    'To see more Yeti Man results, run:\n' +
      (Object.keys(commands) as ReportType[])
        .filter((type) => type !== p.query.type)
        .map((type) => `• ${commands[type]}`)
        .join('\n'),
  );
  if (!shared) {
    const button = (text: string, action_id: string, value: string) => ({
      type: 'button' as const,
      text: { type: 'plain_text' as const, text },
      action_id,
      value,
    });
    blocks.push({
      type: 'actions',
      elements: [
        ...(p.query.type !== 'aos' && p.showAll
          ? [
              button(
                p.query.type === 'me' ? 'Show entries' : 'Show All',
                'yeti_report_expand',
                p.showAll,
              ),
            ]
          : []),
        ...(p.query.type === 'me' && p.previous
          ? [button('Previous', 'yeti_report_page', p.previous)]
          : []),
        ...(p.query.type === 'me' && p.next ? [button('Next', 'yeti_report_page', p.next)] : []),
        button('Refresh', 'yeti_report_refresh', p.pageId),
        ...(p.shareable ? [button('Share to channel', 'yeti_report_share', p.pageId)] : []),
      ],
    });
  }
  if (shared && sharedExpand && p.showAll && p.query.type !== 'me' && p.query.type !== 'aos')
    blocks.push({
      type: 'actions',
      elements: [
        {
          type: 'button',
          action_id: 'yeti_report_public_expand',
          text: { type: 'plain_text', text: 'Show All' },
          value: sharedExpand,
        },
      ],
    });
  // Full lists are packed into sections. Fail explicitly rather than silently omit PAX at Slack's ceiling.
  if (blocks.length > 50) throw new Error('REPORT_TOO_LARGE');
  return { text: fallback.join('\n\n'), blocks };
}
