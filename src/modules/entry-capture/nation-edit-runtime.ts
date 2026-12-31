import type { App } from '@slack/bolt';
import type { ModalView } from '@slack/types';
import { z } from 'zod';
import { timeOption, timeSuggestions } from '../../shared/clock-times.ts';
import { displayTime } from '../../shared/date-format.ts';
import { slackCommand } from '../../shared/slack-command.ts';
import type { createEntryProvider } from '../entry-ledger/entries.ts';
import type { createConfigurationProvider } from '../workspace-foundation/configuration.ts';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { F3Directory } from '../workspace-foundation/f3-nation/directory.ts';
import { privateStatusView } from './editor.ts';
import type { createMessageViews } from './message-views.ts';
import { parseNationTemperature } from './nation-edit-rules.ts';
import {
  addEntryView,
  type NationSearchMetadata,
  type NationViewMetadata,
  nationConfirmationView,
  nationEditError,
  nationEventBlock,
  nationInlineErrorView,
  nationOperationView,
  nationOption,
  nationSearchView,
  nationTemperatureView,
  nationTimeBlock,
  readNationViewMetadata,
} from './nation-edit-views.ts';
import type { createNationEdits } from './nation-edits.ts';
import { createNationSaveController, type SaveViewReference } from './nation-save-controller.ts';
import type { NationWorkouts } from './nation-target.ts';
import { type NationTarget, nationTargetSchema } from './nation-target.ts';

type Client = App['client'];
const viewEnvelope = z.object({ id: z.string(), hash: z.string(), private_metadata: z.string() });
export function registerNationEditRuntime(options: {
  app: App;
  edits: ReturnType<typeof createNationEdits>;
  workouts: NationWorkouts;
  directory: F3Directory;
  entries: Pick<ReturnType<typeof createEntryProvider>, 'getSummaryState'>;
  views: ReturnType<typeof createMessageViews>;
  configuration: Pick<ReturnType<typeof createConfigurationProvider>, 'assertConfigured'>;
  openManual?(context: WorkspaceContext, client: Client): Promise<ModalView>;
  authorizeLocal?(context: WorkspaceContext): Promise<void>;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  entryLink(context: WorkspaceContext, entryId: string): Promise<string | undefined>;
  updateSaveResult(teamId: string, reference: SaveViewReference, view: ModalView): Promise<void>;
}) {
  const { app, edits } = options;
  const saves = createNationSaveController({
    edits,
    resolve: options.resolve,
    update: options.updateSaveResult,
    onError: () =>
      app.logger.info(
        `F3 Nation App save result remains available through ${slackCommand()} nation.`,
      ),
  });
  const later = (work: () => Promise<void>) => {
    setImmediate(() => {
      void work().catch(() =>
        app.logger.info('F3 Nation App editor read requires a current view and access.'),
      );
    });
  };
  async function update(client: Client, id: string, view: ModalView, hash?: string) {
    try {
      await client.views.update({ view_id: id, ...(hash ? { hash } : {}), view });
    } catch {
      app.logger.info('F3 Nation App editor update requires its current private view.');
    }
  }
  async function targetView(context: WorkspaceContext, target: NationTarget) {
    const workout = await edits.inspect(context, target);
    return nationTemperatureView(
      context.actorUserId,
      target,
      workout.base.aoName,
      workout.base.localDate,
      Date.now(),
      workout.weather.status === 'available' ? workout.weather.temperatureF : undefined,
    );
  }
  async function openEntry(
    context: WorkspaceContext,
    entryId: string,
    client: Client,
    viewId: string,
    hash?: string,
  ) {
    try {
      const state = await options.entries.getSummaryState(context, entryId),
        view = await options.views.get(context, entryId);
      if (state.locked) throw new Error('SEASON_LOCKED');
      if (state.entry.status !== 'active' || !view?.canonical || view.status === 'uncertain')
        throw new Error('SOURCE_CHANGED');
      const target = await edits.entryTarget(context, entryId);
      if (target) return update(client, viewId, await targetView(context, target), hash);
      const config = await options.configuration.assertConfigured(context),
        ao = config.aos.find((a) => a.aoId === state.entry.workoutReference.aoId);
      const metadata: NationSearchMetadata = {
        phase: 'search',
        generation: 0,
        actorUserId: context.actorUserId,
        expiresAt: Date.now() + 30 * 60000,
        entryId,
        entryVersion: state.entry.version,
        ...view.canonical,
        regionId: config.f3NationRegionId,
        regionName: config.regionName,
        ...(ao ? { aoId: ao.f3NationAoId, aoName: ao.name } : {}),
        localDate: state.entry.workoutReference.localDate,
      };
      await update(client, viewId, nationSearchView(metadata), hash);
    } catch (error) {
      await update(
        client,
        viewId,
        privateStatusView(
          nationEditError(error instanceof Error ? error.message : 'OPEN_FAILED'),
          'error',
        ),
      );
    }
  }
  app.action('yeti_nation_temperature', async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
    const teamId = body.team.id,
      triggerId = body.trigger_id;
    later(async () => {
      const opened = await client.views.open({
        trigger_id: triggerId,
        view: privateStatusView('Reading the official workout…'),
      });
      if (!opened.view?.id) return;
      try {
        const target = nationTargetSchema.parse(
          JSON.parse(z.object({ value: z.string() }).parse(body.actions[0]).value),
        );
        const container = z
          .object({ channel_id: z.literal(target.channelId) })
          .parse(body.container);
        void container;
        const context = await options.resolve(teamId, body.user.id);
        await update(client, opened.view.id, await targetView(context, target));
      } catch (error) {
        await update(
          client,
          opened.view.id,
          privateStatusView(
            nationEditError(error instanceof Error ? error.message : 'OPEN_FAILED'),
            'error',
          ),
        );
      }
    });
  });
  app.action('yeti_add_entry', async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
    await client.views.open({ trigger_id: body.trigger_id, view: addEntryView() });
  });
  app.action(
    /^yeti_(?:downrange_add|add_entry_(?:backblast|manual))$/,
    async ({ ack, body, client }) => {
      await ack();
      if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
      const teamId = body.team.id,
        userId = body.user.id;
      const triggerId = body.trigger_id;
      const action = z.object({ action_id: z.string() }).parse(body.actions[0]).action_id;
      later(async () => {
        const viewId =
          body.view?.id ??
          (
            await client.views.open({
              trigger_id: triggerId,
              view: privateStatusView('Opening entry editor…'),
            })
          ).view?.id;
        if (!viewId) return;
        try {
          const context = await options.resolve(teamId, userId);
          await options.authorizeLocal?.(context);
          if (action === 'yeti_add_entry_manual') {
            if (!options.openManual) throw Error('OPEN_FAILED');
            await update(
              client,
              viewId,
              await options.openManual(context, client),
              body.view?.hash,
            );
            return;
          }
          const config = await options.configuration.assertConfigured(context);
          const channelId =
            config.downrangeChannelId ?? config.aos.find((a) => a.active)?.channelId;
          if (!channelId) throw Error('SOURCE_CONFIGURATION_CHANGED');
          const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: config.timezone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
          }).formatToParts(new Date());
          const part = (name: string) => parts.find((p) => p.type === name)?.value;
          await update(
            client,
            viewId,
            nationSearchView({
              phase: 'search',
              creation: true,
              generation: 0,
              actorUserId: userId,
              expiresAt: Date.now() + 30 * 60000,
              channelId,
              localDate: `${part('year')}-${part('month')}-${part('day')}`,
            }),
            body.view?.hash,
          );
        } catch (error) {
          await update(
            client,
            viewId,
            privateStatusView(
              nationEditError(error instanceof Error ? error.message : 'OPEN_FAILED'),
              'error',
            ),
          );
        }
      });
    },
  );
  app.action('yeti_nation_link', async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !('trigger_id' in body)) return;
    const teamId = body.team.id,
      triggerId = body.trigger_id;
    later(async () => {
      const opened = await client.views.open({
        trigger_id: triggerId,
        view: privateStatusView('Reading the saved entry…'),
      });
      if (!opened.view?.id) return;
      try {
        const entryId = z.object({ value: z.uuid() }).parse(body.actions[0]).value,
          context = await options.resolve(teamId, body.user.id),
          view = await options.views.get(context, entryId);
        const container = z
          .object({ channel_id: z.string(), message_ts: z.string() })
          .parse(body.container);
        if (
          view?.canonical?.channelId !== container.channel_id ||
          view.canonical.messageTs !== container.message_ts
        )
          throw new Error('SOURCE_CHANGED');
        await openEntry(context, entryId, client, opened.view.id);
      } catch {
        await update(
          client,
          opened.view.id,
          privateStatusView(
            'Reopen the current saved entry to manage its F3 Nation App link.',
            'error',
          ),
        );
      }
    });
  });
  app.options(/yeti_nation_(region|ao|event)/, async ({ ack, body }) => {
    try {
      const b = z
        .object({
          team: z.object({ id: z.string() }),
          user: z.object({ id: z.string() }),
          action_id: z.string(),
          value: z.string().optional(),
          view: z.object({ private_metadata: z.string() }),
        })
        .parse(body);
      const context = await options.resolve(b.team.id, b.user.id);
      await options.configuration.assertConfigured(context);
      const metadata = readNationViewMetadata(b.view.private_metadata, context.actorUserId);
      if (metadata.phase !== 'search') throw new Error('SOURCE_CHANGED');
      const query = (b.value ?? '').toLocaleLowerCase();
      const values =
        b.action_id === 'yeti_nation_region'
          ? (await options.directory.searchRegions(b.value ?? '')).map((r) =>
              nationOption(r.name, String(r.id)),
            )
          : b.action_id === 'yeti_nation_ao' && metadata.regionId
            ? (await options.directory.region(metadata.regionId, context)).aos
                .filter((a) => a.name.toLocaleLowerCase().includes(query))
                .map((a) => nationOption(a.name, String(a.id)))
            : b.action_id === 'yeti_nation_event' && metadata.regionId && metadata.aoId
              ? (
                  await options.workouts.events(
                    metadata.regionId,
                    metadata.aoId,
                    metadata.localDate,
                    context,
                    metadata.creation,
                  )
                )
                  .filter((e) =>
                    `${e.name ?? ''} ${e.startTime ?? 'unscheduled'}`
                      .toLocaleLowerCase()
                      .includes(query),
                  )
                  .map((e) =>
                    nationOption(
                      `${e.startTime ? displayTime(e.startTime.replace(/^(\d{2})(\d{2})$/, '$1:$2')) : 'Unscheduled'} · ${e.name ?? 'Backblast'}`,
                      e.startTime ? String(e.id) : `unscheduled:${e.id}`,
                    ),
                  )
              : [];
      await ack({ options: values.slice(0, 100) });
    } catch {
      await ack({ options: [] });
    }
  });
  app.action(/yeti_nation_(region|ao|date)/, async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !body.view) return;
    const teamId = body.team.id,
      privateView = body.view;
    later(async () => {
      try {
        const v = viewEnvelope.parse(privateView),
          context = await options.resolve(teamId, body.user.id);
        await options.configuration.assertConfigured(context);
        const metadata = readNationViewMetadata(v.private_metadata, context.actorUserId);
        if (metadata.phase !== 'search') throw new Error('SOURCE_CHANGED');
        const action = z
          .object({
            action_id: z.string(),
            selected_option: z.object({ value: z.string() }).optional(),
            selected_date: z.string().optional(),
          })
          .parse(body.actions[0]);
        if (action.action_id === 'yeti_nation_region') {
          const region = await options.directory.region(
            z.coerce.number().int().positive().parse(action.selected_option?.value),
            context,
          );
          metadata.regionId = region.id;
          metadata.regionName = region.name;
          delete metadata.aoId;
          delete metadata.aoName;
        } else if (action.action_id === 'yeti_nation_ao' && metadata.regionId) {
          const ao = (await options.directory.region(metadata.regionId, context)).aos.find(
            (a) => String(a.id) === action.selected_option?.value,
          );
          if (!ao) throw new Error('NATION_EVENT_CHANGED');
          metadata.aoId = ao.id;
          metadata.aoName = ao.name;
        } else if (action.action_id === 'yeti_nation_date')
          metadata.localDate = z.iso.date().parse(action.selected_date);
        delete metadata.eventOption;
        metadata.generation++;
        await update(client, v.id, nationSearchView(metadata), v.hash);
      } catch {
        app.logger.info('F3 Nation App search change requires a current actor-owned view.');
      }
    });
  });
  app.action('yeti_nation_event', async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.view) return;
    const view = body.view;
    later(async () => {
      const metadata = readNationViewMetadata(view.private_metadata, body.user.id);
      if (metadata.phase !== 'search' || !metadata.creation) return;
      const action = z
        .object({
          block_id: z.string(),
          selected_option: z
            .object({
              value: z.string().regex(/^(?:unscheduled:)?[1-9]\d*$/),
              text: z.object({ text: z.string().min(1).max(75) }),
            })
            .nullish(),
        })
        .parse(body.actions[0]);
      if (!metadata.aoId || action.block_id !== nationEventBlock(metadata)) return;
      const selected = action.selected_option;
      if (selected?.value === metadata.eventOption?.value) return;
      metadata.eventOption = selected
        ? { value: selected.value, label: selected.text.text }
        : undefined;
      await update(client, view.id, nationSearchView(metadata), view.hash);
    });
  });
  app.options('yeti_nation_manual_time', async ({ ack, options: selection }) => {
    await ack({ options: timeSuggestions(selection.value ?? '') });
  });
  // These choices are read from the modal state on submission.
  for (const actionId of ['yeti_nation_destination', 'yeti_nation_manual_time']) {
    app.action(actionId, async ({ ack }) => {
      await ack();
    });
  }
  app.view({ callback_id: 'yeti_nation_editor', type: 'view_closed' }, async ({ ack, body }) => {
    saves.close(body.view.id);
    await ack();
  });
  app.view(
    { callback_id: 'yeti_nation_editor', type: 'view_submission' },
    async ({ ack, body, view, client }) => {
      let metadata: NationViewMetadata;
      try {
        metadata = readNationViewMetadata(view.private_metadata, body.user.id);
      } catch {
        await ack({
          response_action: 'update',
          view: privateStatusView(nationEditError('NATION_EDITOR_EXPIRED'), 'error'),
        });
        return;
      }
      if (!body.team?.id) {
        await ack();
        return;
      }
      if (metadata.phase === 'confirm' || metadata.phase === 'retry') {
        await saves.submit({
          teamId: body.team.id,
          userId: body.user.id,
          viewId: view.id,
          view: view as unknown as ModalView,
          intent:
            metadata.phase === 'confirm'
              ? { kind: 'save', request: metadata.request }
              : { kind: 'retry', operationId: metadata.operationId },
          ack: async (response) => {
            await ack(response);
          },
        });
        return;
      }
      if (metadata.phase === 'search' && (!metadata.regionId || !metadata.aoId)) {
        const field = metadata.regionId
          ? `nation_ao_${metadata.regionId}_${metadata.generation}`
          : 'nation_region';
        await ack({
          response_action: 'errors',
          errors: { [field]: 'Choose the official region and AO before selecting a Backblast.' },
        });
        return;
      }
      let temperature: number | undefined, target: NationTarget;
      if (metadata.phase === 'temperature') {
        try {
          temperature = parseNationTemperature(
            view.state.values.nation_temperature?.value &&
              'value' in view.state.values.nation_temperature.value
              ? view.state.values.nation_temperature.value.value
              : undefined,
          );
        } catch {
          await ack({
            response_action: 'errors',
            errors: {
              nation_temperature:
                'Enter a finite temperature from −40 to 120°F. Decimals are supported.',
            },
          });
          return;
        }
        target = metadata.target;
      } else if (metadata.phase === 'search' && metadata.regionId && metadata.aoId) {
        const submittedDate = view.state.values.nation_date?.yeti_nation_date;
        if (
          submittedDate &&
          'selected_date' in submittedDate &&
          submittedDate.selected_date &&
          submittedDate.selected_date !== metadata.localDate
        ) {
          metadata.localDate = z.iso.date().parse(submittedDate.selected_date);
          delete metadata.eventOption;
          metadata.generation++;
          await ack({ response_action: 'update', view: nationSearchView(metadata) });
          return;
        }
        const blockId = nationEventBlock(metadata);
        const value = view.state.values[blockId]?.yeti_nation_event;
        const selected =
          value && 'selected_option' in value ? value.selected_option?.value : undefined;
        const unscheduled = metadata.creation && selected?.startsWith('unscheduled:');
        const eventInstanceId = z.coerce
          .number()
          .int()
          .positive()
          .safeParse(unscheduled ? selected?.slice('unscheduled:'.length) : selected);
        if (!eventInstanceId.success) {
          await ack({
            response_action: 'errors',
            errors: { [blockId]: 'Choose one exact official Backblast.' },
          });
          return;
        }
        if (metadata.creation) {
          const destination = view.state.values.nation_destination?.yeti_nation_destination;
          const channelId =
            destination && 'selected_conversation' in destination
              ? (destination.selected_conversation ?? metadata.channelId)
              : metadata.channelId;
          let manualStartTime: string | undefined;
          if (unscheduled && selected) {
            const timeBlock = nationTimeBlock(selected);
            const time = view.state.values[timeBlock]?.yeti_nation_manual_time;
            const legacyTime = view.state.values.nation_manual_time?.yeti_nation_manual_time;
            const rawTime =
              time && 'selected_option' in time
                ? time.selected_option?.value
                : legacyTime && 'selected_time' in legacyTime
                  ? legacyTime.selected_time
                  : undefined;
            manualStartTime = rawTime ? timeOption(rawTime)?.value : undefined;
            if (!manualStartTime) {
              if (metadata.eventOption?.value !== selected) {
                metadata.eventOption = {
                  value: selected,
                  label:
                    value && 'selected_option' in value
                      ? (value.selected_option?.text?.text ?? 'Unscheduled Backblast')
                      : 'Unscheduled Backblast',
                };
                await ack({ response_action: 'update', view: nationSearchView(metadata) });
              } else {
                await ack({
                  response_action: 'errors',
                  errors: { [timeBlock]: nationEditError('NATION_WORKOUT_TIME_REQUIRED') },
                });
              }
              return;
            }
          }
          target = {
            kind: 'direct',
            ...(manualStartTime ? { manualStartTime } : {}),
            channelId,
            regionId: metadata.regionId,
            aoId: metadata.aoId,
            localDate: metadata.localDate,
            eventInstanceId: eventInstanceId.data,
          };
        } else {
          if (!metadata.entryId || !metadata.entryVersion || !metadata.messageTs) {
            await ack({
              response_action: 'update',
              view: privateStatusView('Reopen the saved entry to continue.', 'error'),
            });
            return;
          }
          target = {
            kind: 'attachment',
            channelId: metadata.channelId,
            messageTs: metadata.messageTs,
            entryId: metadata.entryId,
            entryVersion: metadata.entryVersion,
            regionId: metadata.regionId,
            aoId: metadata.aoId,
            localDate: metadata.localDate,
            eventInstanceId: eventInstanceId.data,
          };
        }
      } else {
        await ack();
        return;
      }
      const teamId = body.team.id;
      await ack({
        response_action: 'update',
        view: privateStatusView('Reading the current F3 Nation App facts and scoring impact…'),
      });
      later(async () => {
        try {
          const context = await options.resolve(teamId, body.user.id),
            workout = await edits.inspect(context, target);
          const next =
            temperature !== undefined || workout.weather.status === 'available'
              ? nationConfirmationView(
                  context.actorUserId,
                  await edits.preview(context, target, temperature),
                )
              : nationTemperatureView(
                  context.actorUserId,
                  target,
                  workout.base.aoName,
                  workout.base.localDate,
                );
          await update(client, view.id, next);
        } catch (error) {
          await update(
            client,
            view.id,
            nationInlineErrorView(
              view as unknown as ModalView,
              error instanceof Error ? error.message : 'PREVIEW_FAILED',
              temperature,
            ),
          );
        }
      });
    },
  );
  app.action(/yeti_nation_(result|review_again)/, async ({ ack, body, client }) => {
    await ack();
    if (body.type !== 'block_actions' || !body.team?.id || !body.view) return;
    const teamId = body.team.id,
      privateView = body.view;
    later(async () => {
      try {
        const context = await options.resolve(teamId, body.user.id),
          action = z.object({ action_id: z.string(), value: z.uuid() }).parse(body.actions[0]),
          row = await edits.result(
            context,
            action.value,
            action.action_id === 'yeti_nation_result',
          );
        const v = viewEnvelope.parse(privateView);
        if (action.action_id === 'yeti_nation_review_again' && row.target.kind === 'attachment') {
          await openEntry(context, row.target.entryId, client, v.id, v.hash);
          return;
        }
        const next =
          action.action_id === 'yeti_nation_review_again'
            ? await targetView(context, await edits.refreshTarget(context, row.target))
            : nationOperationView(
                context.actorUserId,
                row,
                row.entryId ? await options.entryLink(context, row.entryId) : undefined,
              );
        await update(client, v.id, next, v.hash);
        if (action.action_id === 'yeti_nation_result') saves.follow(context, row, v.id);
      } catch (error) {
        await update(
          client,
          privateView.id,
          privateStatusView(
            nationEditError(error instanceof Error ? error.message : 'RESULT_FAILED'),
            'error',
          ),
        );
      }
    });
  });
  async function openResult(
    context: WorkspaceContext,
    operationId: string | undefined,
    triggerId: string,
    client: Client,
  ) {
    later(async () => {
      const opened = await client.views.open({
        trigger_id: triggerId,
        view: privateStatusView('Checking your F3 Nation App save…'),
      });
      if (!opened.view?.id) return;
      try {
        const row = operationId
          ? await edits.result(context, operationId)
          : await edits.latestResult(context);
        await update(
          client,
          opened.view.id,
          nationOperationView(
            context.actorUserId,
            row,
            row.entryId ? await options.entryLink(context, row.entryId) : undefined,
          ),
        );
        saves.follow(context, row, opened.view.id);
      } catch (error) {
        await update(
          client,
          opened.view.id,
          privateStatusView(
            nationEditError(error instanceof Error ? error.message : 'RESULT_FAILED'),
            'error',
          ),
        );
      }
    });
  }
  return { openEntry, openResult, stop: saves.stop };
}
