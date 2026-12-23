import type { App, BlockAction } from '@slack/bolt';
import type { Block, ModalView } from '@slack/types';
import { z } from 'zod';
import { displayWorkoutDate } from '../../shared/date-format.ts';
import { plainText, sectionBlock } from '../../shared/slack-blocks.ts';
import type { createConfigurationProvider } from './configuration.ts';
import { wizardNotice } from './configuration-wizard/errors.ts';
import { mergeWizardValues } from './configuration-wizard/model.ts';
import type { ConfigurationDraft } from './configuration-wizard/repository.ts';
import type { WizardService } from './configuration-wizard/service.ts';
import type { SettingsGroup } from './configuration-wizard/types.ts';
import { configurationStatusView, wizardView } from './configuration-wizard/views.ts';
import type { createWorkspaceContextProvider, WorkspaceContext } from './context.ts';
import type { HomeResult } from './home-results.ts';
import { requireMember } from './members.ts';
import { type AdminHomeStatus, setupHome } from './setup-home.ts';

export function readWizardMetadata(value: string) {
  try {
    return z
      .object({ id: z.uuid(), version: z.number().int().positive() })
      .strict()
      .parse(JSON.parse(value));
  } catch {
    throw new Error('WIZARD_METADATA_INVALID');
  }
}
const messageView = (message: string) => ({
  type: 'modal' as const,
  callback_id: 'yeti_setup_status',
  title: plainText('Yeti configuration'),
  close: plainText('Done'),
  blocks: [sectionBlock(message)],
});
export function registerSetupHandlers(options: {
  app: App;
  appId: string;
  contexts: ReturnType<typeof createWorkspaceContextProvider>;
  configuration: ReturnType<typeof createConfigurationProvider>;
  wizard: WizardService;
  publishHome?(context: WorkspaceContext): Promise<void>;
  homeResult?(context: WorkspaceContext): Promise<HomeResult | undefined>;
  recoverScoring?(
    context: WorkspaceContext,
    draft: ConfigurationDraft,
    viewId: string,
  ): Promise<ModalView | undefined>;
  previewScoring?(
    context: WorkspaceContext,
    draft: ConfigurationDraft,
    viewId: string,
  ): Promise<ModalView>;
  adminStatus?(context: WorkspaceContext): Promise<AdminHomeStatus>;
  adminPanels?: (context: WorkspaceContext) => Promise<Block[]>;
}) {
  const { app, contexts, configuration, wizard } = options;
  const resolve = (teamId: string, actorUserId: string) =>
    contexts.resolveWorkspaceContext({ teamId, actorUserId, appId: options.appId });
  async function recover(
    error: unknown,
    context: WorkspaceContext | undefined,
    meta: ReturnType<typeof readWizardMetadata> | undefined,
    values: unknown,
    viewId: string,
  ) {
    const notice = wizardNotice(error);
    if (context && meta)
      try {
        const draft = await wizard.get(context, meta.id);
        if (draft.viewId !== viewId) throw new Error('DRAFT_VIEW_CONFLICT');
        if (draft.status === 'editing' && draft.expiresAt <= new Date())
          return messageView('This draft expired. Reopen configuration to start a fresh draft.');
        // Do not merge a stale client's edits into a newer server generation.
        const current =
          draft.status === 'editing' && draft.version === meta.version
            ? { ...draft, ...mergeWizardValues(draft, values) }
            : draft;
        return current.status === 'editing'
          ? wizardView({ ...current, error: notice })
          : configurationStatusView(current);
      } catch {}
    return messageView(notice);
  }
  app.event('app_home_opened', async ({ event, body, client }) => {
    if (event.tab !== 'home') return;
    const context = await resolve(body.team_id, event.user);
    await requireMember(context, event.user, client, contexts.assertActive);
    if (options.publishHome) {
      await options.publishHome(context);
      return;
    }
    let isAdmin = true;
    try {
      await contexts.requireAdmin(context);
    } catch {
      isAdmin = false;
    }
    const last = isAdmin ? await wizard.latest(context) : undefined;
    const notice =
      last?.status === 'queued'
        ? 'Configuration save is pending.'
        : last?.status === 'saved'
          ? 'Configuration saved.'
          : last?.error
            ? `Configuration was not saved. ${last.error}`
            : undefined;
    await client.views.publish({
      user_id: event.user,
      view: setupHome(
        await configuration.getSetupStatus(context),
        isAdmin,
        options.homeResult ? undefined : notice,
        last?.status === 'editing' ? last._id : undefined,
        isAdmin ? await options.adminPanels?.(context) : undefined,
        isAdmin ? await options.homeResult?.(context) : undefined,
        isAdmin ? await options.adminStatus?.(context) : undefined,
      ),
    });
  });
  app.action<BlockAction>(
    /^yeti_(?:setup_(?:open|resume)|settings_(?:region|aos|seasons|season|scoring|integrations))$/,
    async ({ ack, body, client }) => {
      await ack();
      if (!('trigger_id' in body) || !body.team?.id) return;
      const opened = await client.views.open({
        trigger_id: body.trigger_id,
        view: messageView('Loading configuration…'),
      });
      if (!opened.view?.id) return;
      try {
        const context = await resolve(body.team.id, body.user.id);
        await contexts.requireAdmin(context);
        await requireMember(context, context.actorUserId, client, contexts.assertActive);
        const action = body.actions[0];
        const id =
          action &&
          'action_id' in action &&
          action.action_id === 'yeti_setup_resume' &&
          'value' in action
            ? action.value
            : undefined;
        const actionId = action && 'action_id' in action ? action.action_id : '';
        const setting = actionId.startsWith('yeti_settings_')
          ? actionId.slice('yeti_settings_'.length)
          : undefined;
        // Cached scoring buttons now enter the season editor instead of a second settings flow.
        const group = (setting === 'season' || setting === 'scoring' ? 'seasons' : setting) as
          | SettingsGroup
          | undefined;
        const seasonId =
          (setting === 'season' || setting === 'scoring') &&
          action &&
          'value' in action &&
          action.value
            ? z.uuid().parse(action.value)
            : undefined;
        let draft = id
          ? await wizard.get(context, id)
          : await wizard.open(context, group, seasonId);
        if (draft.status !== 'editing') throw new Error('DRAFT_VERSION_CONFLICT');
        if (setting === 'seasons' && !seasonId)
          draft = await wizard.change(context, draft._id, draft.version, {}, 'add_season');
        draft = await wizard.attach(context, draft._id, opened.view.id);
        await client.views.update({
          view_id: opened.view.id,
          view:
            (draft.selectedSeasonId
              ? await options.recoverScoring?.(context, draft, opened.view.id)
              : undefined) ?? wizardView(draft),
        });
      } catch (error) {
        await client.views.update({
          view_id: opened.view.id,
          view: messageView(wizardNotice(error)),
        });
      }
    },
  );
  app.options('wizard_select_scoring_season', async ({ ack, body }) => {
    try {
      if (body.type !== 'block_suggestion' || !body.team?.id || !body.view)
        throw new Error('INVALID_SUGGESTION');
      const c = await resolve(body.team.id, body.user.id);
      const meta = readWizardMetadata(body.view.private_metadata);
      const draft = await wizard.get(c, meta.id);
      if (
        draft.viewId !== body.view.id ||
        draft.version !== meta.version ||
        draft.status !== 'editing'
      )
        throw new Error('DRAFT_VIEW_CONFLICT');
      const query = body.value.trim().toLowerCase();
      await ack({
        options: draft.content.seasons
          .filter((s) =>
            `${s.label} ${displayWorkoutDate(s.startDate)} ${displayWorkoutDate(s.endDate)}`
              .toLowerCase()
              .includes(query),
          )
          .slice(0, 100)
          .map((s) => ({
            text: plainText(
              `${s.label || 'New season'} · ${displayWorkoutDate(s.startDate)} → ${displayWorkoutDate(s.endDate)}`.slice(
                0,
                75,
              ),
            ),
            value: s.id,
          })),
      });
    } catch {
      await ack({ options: [] });
    }
  });
  app.options('wizard_field_region', async ({ ack, body }) => {
    let choices: { text: ReturnType<typeof plainText>; value: string }[] = [];
    try {
      if (
        body.type === 'block_suggestion' &&
        body.team?.id &&
        body.view &&
        body.block_id === 'f3_region'
      ) {
        const c = await resolve(body.team.id, body.user.id);
        const meta = readWizardMetadata(body.view.private_metadata);
        choices = (
          await wizard.regionSuggestions(c, meta.id, meta.version, body.view.id, body.value)
        ).map((r) => ({
          text: plainText(`${r.name.slice(0, 50)} (#${r.id})`),
          value: String(r.id),
        }));
      }
    } catch {
      /* Unavailable or unauthorized drafts supply no directory options. */
    }
    await ack({ options: choices });
  });
  app.action<BlockAction>(/^wizard_/, async ({ ack, body, client }) => {
    await ack();
    const action = body.actions[0];
    if (
      !action ||
      !('action_id' in action) ||
      action.action_id.startsWith('wizard_field_') ||
      !body.view ||
      !body.team?.id
    )
      return;
    let context: WorkspaceContext | undefined,
      meta: ReturnType<typeof readWizardMetadata> | undefined;
    try {
      context = await resolve(body.team.id, body.user.id);
      meta = readWizardMetadata(body.view.private_metadata);
      const draft = await wizard.change(
        context,
        meta.id,
        meta.version,
        body.view.state?.values ?? {},
        action.action_id.slice('wizard_'.length),
        'selected_option' in action
          ? action.selected_option?.value
          : 'value' in action
            ? action.value
            : undefined,
      );
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: wizardView(draft),
      });
    } catch (error) {
      await client.views.update({
        view_id: body.view.id,
        hash: body.view.hash,
        view: await recover(error, context, meta, body.view.state?.values ?? {}, body.view.id),
      });
    }
  });
  app.view('yeti_setup_submit', async ({ ack, body, view, client }) => {
    let context: WorkspaceContext | undefined,
      meta: ReturnType<typeof readWizardMetadata> | undefined;
    try {
      context = await resolve(body.team?.id ?? '', body.user.id);
      meta = readWizardMetadata(view.private_metadata);
      const current = await wizard.get(context, meta.id);
      if (
        current.mode === 'standalone' &&
        current.route.step === 'scoring' &&
        current.content.seasons.find((s) => s.id === current.selectedSeasonId)?.version &&
        options.previewScoring
      ) {
        const retained = await wizard.retain(context, meta.id, meta.version, view.state.values);
        await ack({
          response_action: 'update',
          view: await options.previewScoring(context, retained, view.id),
        });
        return;
      }
      const actor = context;
      const { id, version } = meta;
      const advance = () =>
        current.route.step === 'review'
          ? wizard.queue(actor, id, version, view.id, view.state.values)
          : wizard.change(actor, id, version, view.state.values, 'next', undefined, view.id);
      if (current.route.step === 'region' && current.regionConnection) {
        // Credential validation and the AO catalog may exceed Slack's submission deadline.
        const work = advance().then(wizardView, (error) =>
          recover(error, context, meta, view.state.values, view.id),
        );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const result = await Promise.race([
          work,
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), 1600);
          }),
        ]);
        if (timer) clearTimeout(timer);
        if (result) {
          await ack({ response_action: 'update', view: result });
          return;
        }
        await ack({
          response_action: 'update',
          view: messageView('Validating the F3 Nation App connection and loading AOs…'),
        });
        void work
          .then((result) => client.views.update({ view_id: view.id, view: result }))
          .catch(() => app.logger.info('Reopen configuration to continue the region step.'));
        return;
      }
      const next = await advance();
      if (next.status === 'queued') await ack({ response_action: 'clear' });
      else await ack({ response_action: 'update', view: wizardView(next) });
    } catch (error) {
      await ack({
        response_action: 'update',
        view: await recover(error, context, meta, view.state.values, view.id),
      });
    }
  });
  app.view(
    { callback_id: 'yeti_setup_submit', type: 'view_closed' },
    async ({ ack, body, view }) => {
      await ack();
      try {
        const context = await resolve(body.team?.id ?? '', body.user.id),
          meta = readWizardMetadata(view.private_metadata);
        await wizard.cancel(context, meta.id, meta.version, view.id);
      } catch {
        app.logger.info('Stale configuration close was ignored.');
      }
    },
  );
}
