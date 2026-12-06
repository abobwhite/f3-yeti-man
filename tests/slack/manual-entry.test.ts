import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { after, test } from 'node:test';
import {
  history,
  preflight,
  publicSnapshot,
  requireSmoke,
  slackReader,
  smokeConfig,
  smokeEvidence,
  summaries,
  verifySummary,
} from '../../scripts/slack-smoke-support.mjs';

// Only the opt-in CLI supplies run metadata. This file is excluded from ordinary unit/integration/CI runs.
requireSmoke(
  process.env.SLACK_SMOKE_RUN_ID && process.env.SLACK_SMOKE_EVIDENCE_PATH && process.stdin.isTTY,
  'SMOKE_RUNNER_REQUIRED',
);
const config = smokeConfig(['--workspace', 'sandbox'], process.env);
const api = slackReader(config);
const rl = createInterface({ input: process.stdin, output: process.stdout });
const results: Record<string, string> = {};
let botId = '';
let stopped = false;
let firstId = '';
const read = async () => summaries(await history(api, config.aoChannel), config, botId);
const snapshot = async (channels = [config.aoChannel, config.otherChannel]) => {
  // Let ordinary worker ticks settle; compare all app-owned output, not only expected slots.
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return publicSnapshot(
    Object.fromEntries(
      await Promise.all(channels.map(async (channel) => [channel, await history(api, channel)])),
    ),
    config,
    botId,
  );
};
async function confirm(instructions: string) {
  const answer = await rl.question(
    `${instructions}\nType pass only after observing every stated result (anything else fails): `,
    { signal: AbortSignal.timeout(45 * 60_000) },
  );
  requireSmoke(answer.trim().toLowerCase() === 'pass', 'MANUAL_CHECK_NOT_CONFIRMED');
}
function scenario(id: string, check: () => Promise<void>) {
  test(id, { timeout: 46 * 60_000 }, async () => {
    requireSmoke(!stopped, 'PRIOR_SMOKE_CASE_FAILED');
    try {
      await check();
      results[id] = 'passed';
    } catch {
      stopped = true;
      results[id] = 'failed';
      throw new Error(
        `SMOKE_CASE_FAILED:${id}; inspect privately, never paste tokens or roster data into evidence`,
      );
    }
  });
}
after(() => {
  rl.close();
  const evidence = smokeEvidence({
    runId: process.env.SLACK_SMOKE_RUN_ID,
    startedAt: process.env.SLACK_SMOKE_STARTED_AT,
    results,
  });
  writeFileSync(process.env.SLACK_SMOKE_EVIDENCE_PATH, JSON.stringify(evidence, null, 2), {
    mode: 0o600,
    flag: 'wx',
  });
});
scenario('preflight', async () => {
  ({ botId } = await preflight(config, api));
  requireSmoke(
    (await read()).length === 0,
    'SMOKE_REFERENCE_ALREADY_EXISTS: choose a new date/time',
  );
});
scenario('setup', async () => {
  await confirm(
    `As actor A (designated admin), use the app Home Configure setup flow. Confirm the dedicated test region in ${config.timezone}, default scoring bands, automatic replies OFF, the selected AO channel configured (other existing AOs may remain), and a season covering ${config.date} through tomorrow. Set every weekday's unique AO time to 05:30. Confirm Home reports setup complete. As actor B, verify /yeti configure gives admin-only guidance.`,
  );
});
scenario('ao_cancel', async () => {
  const before = await snapshot();
  await confirm(
    `As actor A in the AO channel, run /yeti log. Verify a private modal, fixed AO, today in ${config.timezone} and the 05:30 schedule default. Fill synthetic values, then Cancel. Verify no public form or summary appears.`,
  );
  requireSmoke((await snapshot()) === before, 'CANCEL_CHANGED_PUBLIC_STATE');
});
scenario('ao_save', async () => {
  await confirm(
    `As actor A in the AO channel run /yeti log. Use ${config.date} at ${config.time}, 20°F, and only actor A as PAX. Save. Wait for a saved confirmation and public summary (accepted/pending alone is insufficient). Verify the bold Yeti Man Entry heading, compact AO/date/time, Temperature (2 points) and bold linked PAX, with audit details initially hidden. Expand More details, verify actor A attribution, regional audit timestamps and Entry ID, then collapse again. Modify must remain available in both states. Verify the unresolved-attendee/no-provisional-credit guidance.`,
  );
  firstId = verifySummary(await read(), {
    time: config.time,
    temperature: 20,
    points: 2,
    createdBy: config.actorA,
    updatedBy: config.actorA,
    pax: [config.actorA],
  }).entryId;
});
scenario('non_ao_cancel', async () => {
  const before = await snapshot();
  await confirm(
    'In the non-AO channel run /yeti log. Verify AO is selectable and the form stays private. Select the configured AO, fill values, then Cancel; no summary should be posted in either channel.',
  );
  requireSmoke((await snapshot()) === before, 'CANCEL_CHANGED_PUBLIC_STATE');
});
scenario('non_ao_save', async () => {
  const before = await snapshot([config.otherChannel]);
  await confirm(
    `As actor A in the non-AO channel run /yeti log, select the configured AO, use ${config.date} at ${config.secondaryTime}, 20°F, and only actor A as PAX. Save and wait for the saved link. Verify the public summary appears only in the AO channel.`,
  );
  verifySummary(await read(), {
    time: config.secondaryTime,
    temperature: 20,
    points: 2,
    createdBy: config.actorA,
    updatedBy: config.actorA,
    pax: [config.actorA],
  });
  requireSmoke(
    (await snapshot([config.otherChannel])) === before,
    'PUBLIC_OUTPUT_IN_NON_AO_CHANNEL',
  );
});
scenario('modify_cancel', async () => {
  const before = await snapshot();
  await confirm(
    'As actor B click Modify on the first saved entry. Verify its committed date/time/temperature/PAX are prefilled privately and the public summary stays visible. Change temperature/attendance, then Cancel. Verify saved values and attribution stay unchanged.',
  );
  requireSmoke((await snapshot()) === before, 'CANCEL_CHANGED_PUBLIC_STATE');
});
scenario('modify_save', async () => {
  await confirm(
    'As actor B Modify the first entry to 10°F and attendance containing actors A and B. Save and wait for the public summary. Verify 4 points per PAX, original actor A submitter and latest actor B modifier.',
  );
  verifySummary(await read(), {
    time: config.time,
    entryId: firstId,
    temperature: 10,
    points: 4,
    createdBy: config.actorA,
    updatedBy: config.actorB,
    pax: [config.actorA, config.actorB],
  });
});
scenario('duplicate', async () => {
  const before = await snapshot();
  await confirm(
    `Attempt a fresh manual Save for ${config.date} at ${config.time}, with different temperature/attendance. Verify a red actionable duplicate alert and existing-summary link in the private editable form. Check the complete proposed AO/date/time/temperature/PAX/DST offset is preserved. Change an input to verify it remains editable, then Cancel. Verify no new public record and no replaced attendance.`,
  );
  requireSmoke((await snapshot()) === before, 'DUPLICATE_CHANGED_PUBLIC_STATE');
});
scenario('concurrent', async () => {
  await confirm(
    'Open separate Modify editors for the first entry as actors A and B. A saves 0°F first; wait for its summary. B then submits -10°F from the stale editor. Verify B receives a private conflict with its proposal preserved, cannot overwrite A without explicit review, and can Cancel without replaying old state.',
  );
  verifySummary(await read(), {
    time: config.time,
    entryId: firstId,
    temperature: 0,
    points: 5,
    createdBy: config.actorA,
    updatedBy: config.actorA,
    pax: [config.actorA, config.actorB],
  });
});
scenario('invalid_future', async () => {
  const before = await snapshot();
  await confirm(
    'In a fresh private form verify -41°F, 121°F, fractional temperature, empty PAX and missing time cannot commit. With a season including tomorrow, attempt a tomorrow workout; verify future-start rejection. Cancel afterward.',
  );
  requireSmoke((await snapshot()) === before, 'INVALID_ENTRY_CHANGED_PUBLIC_STATE');
});
scenario('expired', async () => {
  const before = await snapshot();
  await confirm(
    'Open and fill a fresh private form, then leave it untouched for 31 minutes after the last interaction. Save must report expiry in a red alert without creating credit. Use Back / Edit inputs and verify a fresh form preserves all proposed values, requires explicit review of current settings/entry state and cannot replay the expired Save. Cancel afterward.',
  );
  requireSmoke((await snapshot()) === before, 'EXPIRED_ENTRY_CHANGED_PUBLIC_STATE');
});
