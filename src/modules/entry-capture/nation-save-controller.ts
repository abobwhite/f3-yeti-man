import { randomUUID } from 'node:crypto';
import type { ModalView } from '@slack/types';
import type { WorkspaceContext } from '../workspace-foundation/context.ts';
import type { NationEditOperation, NationEditRequest } from './nation-edit-repository.ts';
import { nationEditFailureCode } from './nation-edit-rules.ts';
import {
  nationConfirmationView,
  nationInlineErrorView,
  nationOperationView,
} from './nation-edit-views.ts';
import type { createNationEdits } from './nation-edits.ts';

type Intent = { kind: 'save'; request: NationEditRequest } | { kind: 'retry'; operationId: string };
type Outcome =
  | { context: WorkspaceContext; row: NationEditOperation }
  | { view: ModalView }
  | { closed: true };
export type SaveViewReference = { viewId: string } | { externalId: string };
type Ack = (
  response: { response_action: 'clear' } | { response_action: 'update'; view: ModalView },
) => Promise<void>;
const pending = (row: NationEditOperation) =>
  row.status === 'pending' || row.status === 'processing';

/** Live modal presentation only; saved operations and all write recovery remain durable in edits. */
export function createNationSaveController(options: {
  edits: Pick<
    ReturnType<typeof createNationEdits>,
    'submit' | 'runOnce' | 'result' | 'observeResult' | 'preview' | 'refreshTarget'
  >;
  resolve(teamId: string, userId: string): Promise<WorkspaceContext>;
  update(teamId: string, reference: SaveViewReference, view: ModalView): Promise<void>;
  onError(): void;
  now?: () => number;
  acknowledgementMs?: number;
  pollMs?: number;
  watchMs?: number;
}) {
  const active = new Map<string, object>();
  const now = options.now ?? Date.now;
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, options.pollMs ?? 200));
  const kick = () => {
    void options.edits.runOnce().catch(options.onError);
  };
  function release(viewId: string, owner: object) {
    if (active.get(viewId) === owner) active.delete(viewId);
  }
  async function wait(
    context: WorkspaceContext,
    row: NationEditOperation,
    viewId: string,
    owner: object,
  ): Promise<Outcome> {
    const deadline = now() + (options.watchMs ?? 180000);
    while (pending(row) && now() < deadline) {
      if (active.get(viewId) !== owner) return { closed: true };
      await pause();
      if (active.get(viewId) !== owner) return { closed: true };
      row = await options.edits.observeResult(context, row.operationId);
    }
    return active.get(viewId) === owner ? { context, row } : { closed: true };
  }
  async function begin(
    context: WorkspaceContext,
    intent: Intent,
  ): Promise<{ row: NationEditOperation } | { view: ModalView }> {
    if (intent.kind === 'save') return { row: await options.edits.submit(context, intent.request) };
    const previous = await options.edits.result(context, intent.operationId);
    if (previous.status === 'succeeded') return { row: previous };
    // An unknown or remote-only result can only reconcile the existing operation, never POST again.
    if (previous.remoteStarted || previous.remoteComplete || pending(previous))
      return { row: await options.edits.result(context, previous.operationId, true) };
    const target = await options.edits.refreshTarget(context, previous.target);
    const fresh = await options.edits.preview(context, target, previous.temperatureF);
    const fields = [
      'configurationRevision',
      'eventInstanceId',
      'entryVersion',
      'factFingerprint',
      'weatherFingerprint',
    ] as const;
    if (fields.some((key) => previous[key] !== fresh.request[key]))
      return { view: nationConfirmationView(context.actorUserId, fresh) };
    return { row: await options.edits.submit(context, fresh.request) };
  }
  function render(outcome: Outcome, view: ModalView, errorCode?: string): ModalView {
    const result = errorCode
      ? nationInlineErrorView(view, errorCode)
      : 'view' in outcome
        ? outcome.view
        : 'row' in outcome
          ? nationOperationView(outcome.context.actorUserId, outcome.row)
          : view;
    return { ...result, external_id: `yeti-weather-result-${randomUUID()}` };
  }
  async function deliver(
    teamId: string,
    viewId: string,
    owner: object,
    externalId: string,
    view: ModalView,
  ) {
    for (let attempt = 0; attempt < 5 && active.get(viewId) === owner; attempt++) {
      try {
        await options.update(teamId, { externalId }, view);
        return;
      } catch (error) {
        // Slack may not have applied the submission acknowledgement yet. Never address another view.
        const data =
          typeof error === 'object' && error !== null && 'data' in error ? error.data : undefined;
        if (
          !(
            typeof data === 'object' &&
            data !== null &&
            'error' in data &&
            data.error === 'not_found'
          ) ||
          attempt === 4
        )
          throw error;
        await pause();
      }
    }
  }
  return {
    close(viewId: string) {
      active.delete(viewId);
    },
    stop() {
      active.clear();
    },
    async submit(args: {
      teamId: string;
      userId: string;
      viewId: string;
      view: ModalView;
      intent: Intent;
      ack: Ack;
    }) {
      const owner = {};
      active.set(args.viewId, owner);
      const operationId =
        args.intent.kind === 'save' ? args.intent.request.operationId : args.intent.operationId;
      const work = (async (): Promise<Outcome> => {
        const context = await options.resolve(args.teamId, args.userId);
        if (active.get(args.viewId) !== owner) return { closed: true };
        const started = await begin(context, args.intent);
        if ('view' in started) return started;
        if (pending(started.row)) kick();
        return wait(context, started.row, args.viewId, owner);
      })().then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ outcome: { closed: true } as Outcome, error }),
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await Promise.race([
        work,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), options.acknowledgementMs ?? 2000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      if (completed) {
        try {
          if (
            !('error' in completed) &&
            ('closed' in completed.outcome ||
              ('row' in completed.outcome && completed.outcome.row.status === 'succeeded'))
          )
            await args.ack({ response_action: 'clear' });
          else
            await args.ack({
              response_action: 'update',
              view: render(
                completed.outcome,
                args.view,
                'error' in completed ? nationEditFailureCode(completed.error) : undefined,
              ),
            });
        } finally {
          release(args.viewId, owner);
        }
        return;
      }
      const externalId = `yeti-weather-saving-${randomUUID()}`;
      await args.ack({
        response_action: 'update',
        view: {
          ...nationOperationView(args.userId, {
            operationId,
            status: 'processing',
          } as NationEditOperation),
          external_id: externalId,
        },
      });
      // The unique saving external_id is absent until Slack applies this acknowledgement.
      // The result replaces it with another ID, so an old delivery cannot overwrite a newer editor.
      void work
        .then(async (completed) => {
          if (
            active.get(args.viewId) !== owner ||
            ('closed' in completed.outcome && !('error' in completed))
          )
            return;
          await deliver(
            args.teamId,
            args.viewId,
            owner,
            externalId,
            render(
              completed.outcome,
              args.view,
              'error' in completed ? nationEditFailureCode(completed.error) : undefined,
            ),
          );
        })
        .catch(options.onError)
        .finally(() => release(args.viewId, owner));
    },
    follow(context: WorkspaceContext, row: NationEditOperation, viewId: string) {
      if (!pending(row)) return;
      const owner = {};
      active.set(viewId, owner);
      kick();
      const externalId = `yeti-weather-saving-${randomUUID()}`;
      void (async () => {
        await options.update(
          context.teamId,
          { viewId },
          { ...nationOperationView(context.actorUserId, row), external_id: externalId },
        );
        return wait(context, row, viewId, owner);
      })()
        .then(async (outcome) => {
          if ('closed' in outcome || active.get(viewId) !== owner) return;
          await deliver(
            context.teamId,
            viewId,
            owner,
            externalId,
            render(outcome, nationOperationView(context.actorUserId, row)),
          );
        })
        .catch(options.onError)
        .finally(() => release(viewId, owner));
    },
  };
}
