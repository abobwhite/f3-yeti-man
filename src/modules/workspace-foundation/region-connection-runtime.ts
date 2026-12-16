import type { App } from '@slack/bolt';
import type { ModalView } from '@slack/types';
import { z } from 'zod';
import { plainText, sectionBlock } from '../../shared/slack-blocks.ts';
import type { WorkspaceContext } from './context.ts';
import type { F3Directory } from './f3-nation/directory.ts';
import { requireMember } from './members.ts';
import { regionalConnectionNotice, regionConnectionView } from './region-connection-view.ts';
import type { RegionConnections } from './region-connections.ts';

const metadataSchema = z.object({
  version: z.number().int().nonnegative(),
  regionId: z.number().int().positive().optional(),
  operationId: z.uuid(),
});
const progress = (text: string): ModalView => ({
  type: 'modal',
  callback_id: 'yeti_region_connection_status',
  title: plainText('F3 Nation App connection'),
  close: plainText('Done'),
  blocks: [sectionBlock(text)],
});
export function registerRegionConnectionRuntime(options: {
  app: App;
  connections: RegionConnections;
  directory: F3Directory;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  assertActive(context: WorkspaceContext): Promise<unknown>;
  requireAdmin(context: WorkspaceContext): Promise<void>;
  publish(context: WorkspaceContext, message: string): Promise<void>;
}) {
  const { app, connections } = options;
  const later = (work: () => Promise<void>) =>
    setImmediate(() => {
      void work().catch(() => app.logger.info('Reopen the private regional connection from Home.'));
    });
  app.view({ callback_id: 'yeti_region_connection', type: 'view_closed' }, async ({ ack }) => {
    await ack();
  });
  app.action('yeti_region_connection_open', async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
    const teamId = body.team.id,
      userId = body.user.id,
      triggerId = body.trigger_id;
    later(async () => {
      const opened = await client.views.open({
        trigger_id: triggerId,
        view: progress('Reading the connection…'),
      });
      if (!opened.view?.id) return;
      try {
        const context = await options.resolve(teamId, userId);
        await options.requireAdmin(context);
        await requireMember(context, context.actorUserId, client, options.assertActive);
        await client.views.update({
          view_id: opened.view.id,
          view: regionConnectionView(await connections.status(context), crypto.randomUUID()),
        });
      } catch (error) {
        await client.views.update({
          view_id: opened.view.id,
          view: progress(regionalConnectionNotice(error)),
        });
      }
    });
  });
  app.options('regional_region', async ({ ack, body }) => {
    const work = (async () => {
      const b = z
        .object({
          team: z.object({ id: z.string() }),
          user: z.object({ id: z.string() }),
          value: z.string().optional(),
        })
        .parse(body);
      const context = await options.resolve(b.team.id, b.user.id);
      await options.requireAdmin(context);
      return (await options.directory.searchRegions(b.value ?? '')).map((r) => ({
        text: plainText(r.name.slice(0, 75)),
        value: String(r.id),
      }));
    })().catch(() => []);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const values = await Promise.race([
      work,
      new Promise<Awaited<typeof work>>((resolve) => {
        timer = setTimeout(() => resolve([]), 2400);
      }),
    ]);
    if (timer) clearTimeout(timer);
    await ack({ options: values });
  });

  app.view(
    { callback_id: 'yeti_region_connection', type: 'view_submission' },
    async ({ ack, body, view, client }) => {
      if (!body.team?.id) {
        await ack();
        return;
      }
      let meta: z.infer<typeof metadataSchema>;
      try {
        meta = metadataSchema.parse(JSON.parse(view.private_metadata));
      } catch {
        await ack({
          response_action: 'update',
          view: progress('Reopen the connection form to continue.'),
        });
        return;
      }
      const key = view.state.values.regional_key?.regional_key;
      const keyValue = key && 'value' in key ? key.value : undefined;
      const region = view.state.values.regional_region?.regional_region;
      const selected =
        region && 'selected_option' in region ? region.selected_option?.value : undefined;
      const regionId = meta.regionId ?? Number(selected);
      if (!keyValue?.trim() || !Number.isSafeInteger(regionId) || regionId <= 0) {
        await ack({
          response_action: 'errors',
          errors: {
            [!keyValue?.trim() ? 'regional_key' : 'regional_region']:
              'Provide a region and its API key.',
          },
        });
        return;
      }
      let context: WorkspaceContext | undefined;
      const teamId = body.team.id,
        userId = body.user.id;
      const work = (async () => {
        try {
          context = await options.resolve(teamId, userId);
          await requireMember(context, context.actorUserId, client, options.assertActive);
          await connections.save(context, regionId, keyValue, meta.version, meta.operationId);
          return { ok: true as const };
        } catch (error) {
          return { ok: false as const, error: regionalConnectionNotice(error) };
        }
      })();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1800);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const status = meta.regionId
        ? { version: meta.version, f3NationRegionId: meta.regionId }
        : undefined;
      if (result) {
        if (result.ok) {
          await ack({ response_action: 'clear' });
          void (
            context
              ? options.publish(context, 'F3 Nation App connection saved.')
              : Promise.resolve()
          ).catch(() => {});
        } else
          await ack({
            response_action: 'update',
            view: regionConnectionView(status, meta.operationId, result.error),
          });
        return;
      }
      await ack({
        response_action: 'update',
        view: progress('Validating and saving the connection…'),
      });
      void work
        .then(async (result) => {
          try {
            await client.views.update({
              view_id: view.id,
              view: result.ok
                ? progress('F3 Nation App connection saved. Continue competition setup from Home.')
                : regionConnectionView(status, meta.operationId, result.error),
            });
          } catch {
            /* Reopening Home recovers the committed connection. */
          }
          if (context)
            await options.publish(
              context,
              result.ok
                ? 'F3 Nation App connection saved.'
                : `Connection not saved. ${result.error}`,
            );
        })
        .catch(() => app.logger.info('Connection outcome is available from Home.'));
    },
  );
}
