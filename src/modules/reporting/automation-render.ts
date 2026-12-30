import type { KnownBlock } from '@slack/types';
import { defaultChallengeThreshold } from '../../shared/challenge-threshold.ts';
import { displayPoints, displayWorkoutDate } from '../../shared/date-format.ts';
import { actionBlock, button, sectionParagraphs } from '../../shared/slack-blocks.ts';
import { escapeSlackText } from '../../shared/slack-form-blocks.ts';
import type { LedgerReportReads } from '../entry-ledger/report-reads.ts';
import type { AutomationInput } from './automation-rules.ts';
import {
  buildCompetitionReport,
  type ReportType,
  reportDefinitions,
  visibleReportRows,
} from './competition.ts';
import { safeReportLabel } from './labels.ts';
import { reportCommands, reportLocalTime } from './report-view.ts';

export type AutomationSource = Awaited<ReturnType<LedgerReportReads['read']>>;
/** Every section consumes the same ledger snapshot and the same identity lookup. */
export function renderAutomation(
  input: AutomationInput,
  source: AutomationSource,
  labels: ReadonlyMap<string, string>,
  timing?: { at: Date; late: boolean; runId?: string },
) {
  const blocks: KnownBlock[] = [];
  const fallback: string[] = [];
  function append(paragraphs: string[], accessible = paragraphs) {
    blocks.push(...sectionParagraphs(paragraphs));
    fallback.push(...accessible);
  }
  const season = source.context.season;
  const threshold = season.completionThreshold ?? defaultChallengeThreshold;
  append([
    `*${escapeSlackText(input.name)}*`,
    `*Season*: ${escapeSlackText(season.label.replace(/[–—]/g, ' - '))} · ${displayWorkoutDate(season.startDate)} → ${displayWorkoutDate(season.endDate)}\n*As of*: ${reportLocalTime(source.context.generatedAt, source.context.timezone)}${timing?.late ? '\n_Late report; earlier missed runs coalesced._' : ''}`,
  ]);
  const aos = new Map(
    source.aos.map((a) => [a.aoId, safeReportLabel(a.name) + (a.active ? '' : ' (inactive)')]),
  );
  for (const [index, section] of input.sections.entries()) {
    if (section.aoId && !aos.has(section.aoId)) throw new Error('REPORT_AO_UNKNOWN');
    const built = buildCompetitionReport(section.type, source.facts, labels, '', section.aoId, aos);
    const rows = visibleReportRows(section.type, built.rows);
    const selected = section.type === 'aos' ? rows : rows.slice(0, section.rowLimit);
    const content = [
      `*${reportDefinitions[section.type].title} - ${escapeSlackText(section.aoId ? (aos.get(section.aoId) ?? 'Former AO') : source.context.regionName)}*`,
      ...(built.aoTotal !== undefined ? [`*AO total*: ${displayPoints(built.aoTotal)}`] : []),
      ...(selected.length < rows.length ? [`_Top ${selected.length} of ${rows.length} PAX_`] : []),
    ];
    const accessible = [...content];
    for (const row of selected) {
      const plainName = escapeSlackText(
        section.type === 'aos'
          ? (aos.get(row.id) ?? 'Former AO')
          : `@${safeReportLabel(labels.get(row.id) === row.id ? 'PAX' : (labels.get(row.id) ?? 'PAX'))}`,
      );
      const name =
        section.type === 'aos'
          ? plainName
          : /^[A-Z][A-Z0-9]+$/.test(row.id)
            ? `<@${row.id}>`
            : 'PAX';
      const score =
        section.type === 'cold'
          ? `${row.cold} ${row.cold === 1 ? 'entry' : 'entries'} at ≤32°F`
          : displayPoints(row.points, section.aoId ? 'AO' : undefined) +
            (!section.aoId && section.type === 'leaderboard' && row.points >= threshold
              ? ' :white_check_mark:'
              : '');
      const values = [score];
      if (section.aoId) {
        if (section.type === 'cold') values.push(displayPoints(row.points, 'AO'));
        values.push(displayPoints(row.regionalPoints, 'total'));
      }
      for (const detail of section.details) {
        if (detail === 'days')
          values.push(`${row.days} qualifying ${row.days === 1 ? 'day' : 'days'}`);
        if (detail === 'attendanceCount')
          values.push(
            `${row.attendanceCount} ${row.attendanceCount === 1 ? 'attendance' : 'attendances'}`,
          );
        if (detail === 'entries')
          values.push(`${row.days} ${row.days === 1 ? 'entry' : 'entries'}`);
        if (detail === 'points' && !section.aoId) values.push(displayPoints(row.points));
      }
      content.push(`${row.rank}. ${name} · ${values.join(' · ')}`);
      accessible.push(`${row.rank}. ${plainName} · ${values.join(' · ')}`);
    }
    if (!selected.length) {
      content.push('No scores yet.');
      accessible.push('No scores yet.');
    }
    append(content, accessible);
    if (timing?.runId && rows.length > selected.length && section.type !== 'aos')
      blocks.push(
        actionBlock(
          button(
            'Show All',
            'yeti_automation_expand',
            JSON.stringify({ runId: timing.runId, index }),
          ),
        ),
      );
  }
  const included = input.sections.map((s) => s.type as ReportType);
  append([
    'To see more Yeti Man results, run:\n' +
      (Object.keys(reportCommands) as ReportType[])
        .filter((t) => !included.includes(t))
        .map((t) => `• ${reportCommands[t]}`)
        .join('\n'),
  ]);
  const text = fallback.join('\n\n');
  const formatted = blocks
    .map((b) => (b.type === 'section' ? (b.text?.text ?? '') : ''))
    .join('\n\n');
  if (blocks.length > 50 || text.length > 39000 || formatted.length > 39000)
    throw new Error('REPORT_TOO_LARGE');
  return { text, blocks };
}
