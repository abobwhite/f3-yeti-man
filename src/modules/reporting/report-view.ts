import type { KnownBlock } from '@slack/types';
import { reportDefinitions } from './competition.ts';
import type { CompetitionPage } from './reports.ts';

export function renderCompetitionReport(p: CompetitionPage, shared = false) {
  const plain = (text: string): KnownBlock => ({
    type: 'section',
    text: { type: 'plain_text', text },
  });
  const s = p.context.season;
  const title = `${reportDefinitions[p.query.type].title}${p.aoLabel ? ` · ${p.aoLabel}` : ''}`;
  const blocks: KnownBlock[] = [
    plain(title),
    plain(
      `${p.context.regionName} · ${s.label} (season:${s.selector})\n${s.startDate} → ${s.endDate} · ${p.context.timezone} · ${s.locked ? 'Locked' : 'Open'}\nGenerated ${p.context.generatedAt.toISOString()}\nScoring ${p.context.generationId} · ${
        p.context.policies
          .slice(0, 5)
          .map((x) => `revision ${x.scoringPolicyRevision}`)
          .join(', ') +
        (p.context.policies.length > 5 ? ` (+${p.context.policies.length - 5} policies)` : '')
      }`,
    ),
  ];
  if (p.context.pending)
    blocks.push(
      plain(
        'Scoring update in progress. Showing the last complete scoring generation; refresh and review before sharing.',
      ),
    );
  if (p.aoTotal !== undefined)
    blocks.push(plain(`AO total: ${p.aoTotal} points across all credited PAX.`));
  if (p.personal) {
    const r = p.personal;
    blocks.push(
      plain(
        `${r.label}: ${r.points} points · ${r.days} qualifying days · ${r.attendanceCount} entries\nRank ${r.rank || '—'} · ${r.points >= 40 ? 'Patch earned' : `${r.remaining} points to patch`}`,
      ),
    );
  }
  blocks.push(
    plain(
      `${shared ? 'Shared snapshot · ' : ''}${p.query.type === 'me' ? 'Entry history' : 'Rows'} ${p.start}–${p.end} of ${p.total} · ${p.entryCount} active competition entries in season`,
    ),
  );
  for (const r of p.rows) {
    const text =
      p.query.type === 'me'
        ? `${r.label} · ${r.detail}\n${r.points} points · Entry ${r.id}`
        : p.query.type === 'aos'
          ? `${r.rank}. ${r.label} · ${r.points} points\n${r.days} competition entries · ${r.attendanceCount} attendance instances`
          : `${r.rank}. ${r.label}${r.label === r.id ? '' : ` (${r.id})`} · ${p.query.type === 'cold' ? `${r.cold} entries at ≤32°F · ` : ''}${p.aoTotal !== undefined ? `${r.points} AO points · ${r.regionalPoints} regional points` : `${r.points} points`}\n${r.days} qualifying days · ${r.attendanceCount} entries · ${r.regionalPoints >= 40 ? 'Regional patch earned' : 'Regional patch pending'}`;
    const block = plain(text);
    if (r.url && block.type === 'section')
      block.accessory = {
        type: 'button',
        action_id: 'yeti_report_entry_link',
        text: { type: 'plain_text', text: 'View entry' },
        url: r.url,
      };
    blocks.push(block);
  }
  if (!p.rows.length) blocks.push(plain('No saved competition entries match this report.'));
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
        ...(p.previous ? [button('Previous', 'yeti_report_page', p.previous)] : []),
        ...(p.next ? [button('Next', 'yeti_report_page', p.next)] : []),
        button('Refresh', 'yeti_report_refresh', p.pageId),
        ...(p.shareable ? [button('Share to channel', 'yeti_report_share', p.pageId)] : []),
      ],
    });
    if (!p.channelId)
      blocks.push(
        plain(
          'To share, run this command in a local public channel where you and the app are members.',
        ),
      );
  }
  return {
    text: [title, ...blocks.filter((b) => b.type === 'section').map((b) => b.text?.text ?? '')]
      .join('\n')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;'),
    blocks,
  };
}
