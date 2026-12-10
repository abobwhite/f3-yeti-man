import type { App } from '@slack/bolt';
import { z } from 'zod';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import { parseReportCommand, reportHelp } from './competition.ts';
import { renderCompetitionReport } from './report-view.ts';
import type { CompetitionReports } from './reports.ts';
import { SeasonSelectionRequired } from './season-selector.ts';
import { type createReportSharing, reportShareMessage } from './share.ts';
export function reportError(error: unknown) {
  if (error instanceof SeasonSelectionRequired)
    return `Choose a season explicitly: ${error.upcoming.map((s) => `season:${s.selector} (${s.label})`).join(', ') || 'ask an admin to configure a season'}.`;
  const code = error instanceof Error ? error.message : '';
  if (code.startsWith('SETUP_REQUIRED:'))
    return `Ask an admin to finish setup in app Home: ${code.slice('SETUP_REQUIRED:'.length).split('|').join(', ')}.`;
  if (code === 'REPORT_SEASON_UNKNOWN')
    return 'That season selector is not configured. Check its selector in the app Home and try again.';
  if (code === 'REPORT_AO_UNKNOWN')
    return 'Choose one configured local AO by its full name or channel ID. This AO was not found or its name is ambiguous.';
  if (code === 'REPORT_COMMAND_INVALID') return reportHelp;
  if (/REFRESH_REQUIRED|SCORING_UPDATE_IN_PROGRESS/.test(code))
    return 'This report has expired or competition data changed. Run the report again and review it before sharing.';
  if (code === 'REPORT_TOO_LARGE')
    return 'This season exceeds the report size limit. Ask an admin for assistance.';
  return 'The report is unavailable. Check your workspace/channel access, then run the command again. No report was published.';
}
export function registerReportRuntime(options: {
  app: App;
  reports: CompetitionReports;
  sharing: ReturnType<typeof createReportSharing>;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  authorize(c: WorkspaceContext, channelId: string): Promise<unknown>;
  assertReady(c: WorkspaceContext): Promise<unknown>;
}) {
  const { app } = options;
  for (const action of [
    'yeti_report_page',
    'yeti_report_refresh',
    'yeti_report_share',
    'yeti_report_expand',
    'yeti_report_public_expand',
  ])
    app.action(action, async ({ ack, body, respond }) => {
      await ack();
      try {
        const parsed = z
          .object({
            type: z.literal('block_actions'),
            team: z.object({ id: z.string() }),
            user: z.object({ id: z.string() }),
            actions: z.array(z.object({ value: z.uuid() })).length(1),
          })
          .parse(body);
        const c = await options.resolve(parsed.team.id, parsed.user.id);
        await options.assertReady(c);
        const id = parsed.actions[0].value;
        if (action === 'yeti_report_public_expand') {
          const source = z
            .object({
              container: z.object({
                type: z.literal('message'),
                channel_id: z.string(),
                message_ts: z.string().regex(/^\d+\.\d+$/),
              }),
              channel: z.object({ id: z.string() }),
            })
            .parse(body);
          if (source.container.channel_id !== source.channel.id)
            throw new Error('REPORT_SHARED_VIEW_UNAVAILABLE');
          const page = await options.sharing.expandShared(c, id, {
            channelId: source.channel.id,
            messageTs: source.container.message_ts,
          });
          await respond({
            response_type: 'ephemeral',
            replace_original: false,
            ...renderCompetitionReport(page),
          });
          return;
        }
        if (action === 'yeti_report_share') {
          const receipt = await options.sharing.request(c, id);
          await respond({
            response_type: 'ephemeral',
            replace_original: false,
            text: reportShareMessage(receipt.status),
          });
          return;
        }
        const page =
          action === 'yeti_report_refresh'
            ? await options.reports.refresh(c, id)
            : action === 'yeti_report_expand'
              ? await options.reports.expand(c, id)
              : await options.reports.get(c, id);
        await respond({
          response_type: 'ephemeral',
          replace_original: true,
          ...renderCompetitionReport(page),
        });
      } catch (error) {
        await respond({
          response_type: 'ephemeral',
          replace_original: false,
          text: reportError(error),
        });
      }
    });
  app.action('yeti_report_entry_link', async ({ ack }) => {
    await ack();
  });
  return {
    async command(
      c: WorkspaceContext,
      text: string,
      channelId: string,
      respond: (
        message: ReturnType<typeof renderCompetitionReport> | { text: string },
      ) => Promise<unknown>,
    ) {
      let query: ReturnType<typeof parseReportCommand>;
      try {
        query = parseReportCommand(text);
      } catch (error) {
        await respond({ text: reportError(error) });
        return true;
      }
      if (!query) return false;
      try {
        await options.assertReady(c);
        let allowed: string | undefined;
        try {
          await options.authorize(c, channelId);
          if (channelId.startsWith('C')) allowed = channelId;
        } catch {
          /* DM and unsupported channels remain private-only. */
        }
        await respond(renderCompetitionReport(await options.reports.create(c, query, allowed)));
      } catch (error) {
        await respond({ text: reportError(error) });
      }
      return true;
    },
  };
}
