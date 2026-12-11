import type { ModalView } from '@slack/types';
import { automationStatusView } from './automation-views.ts';

export type AutomationSaveOutcome = { view?: ModalView; notify(): Promise<void> };
type SaveResponse = { response_action: 'clear' } | { response_action: 'update'; view: ModalView };

/** Limit the whole submission, including authorization, to Slack's acknowledgment budget.
 * Persistence/recovery belongs to durable save jobs; this controls only where results appear. */
export async function acknowledgeAutomationSave(
  work: Promise<AutomationSaveOutcome>,
  ack: (response: SaveResponse) => Promise<void>,
  onError: () => void,
  acknowledgementMs = 2000,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = work.catch((): AutomationSaveOutcome => {
    onError();
    return {
      view: automationStatusView(
        'The save result could not be confirmed. Reopen Manage reports to check current settings.',
        'error',
      ),
      async notify() {},
    };
  });
  const completed = await Promise.race([
    outcome,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), acknowledgementMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  if (completed) {
    await ack(
      completed.view
        ? { response_action: 'update', view: completed.view }
        : { response_action: 'clear' },
    );
    return;
  }
  await ack({ response_action: 'clear' });
  // After closing, deliver automatically through Home, never an obsolete view ID.
  void outcome.then((result) => result.notify()).catch(onError);
}
