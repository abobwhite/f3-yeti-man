import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  createMessageViews,
  MessageView,
} from '../../../src/modules/entry-capture/message-views.ts';
import {
  renderSummary,
  type SummaryState,
  savedConfirmation,
  summaryLink,
} from '../../../src/modules/entry-capture/summary.ts';
import {
  AutomaticDeliveryDeferred,
  AutomaticDeliverySuppressed,
  createSummaryDelivery,
  retryDelay,
} from '../../../src/modules/entry-capture/summary-delivery.ts';
import type { SummaryJob } from '../../../src/modules/entry-ledger/summary-outbox.ts';

const entryId = crypto.randomUUID();
const regionId = crypto.randomUUID();
const now = new Date('2026-11-01T00:00:00Z');
export function summaryFixture(): SummaryState {
  return {
    aoName: 'AO <test>',
    channelId: 'CAO',
    locked: false,
    warnings: ['Unresolved <name>'],
    entry: {
      _id: entryId,
      entryId,
      schemaVersion: 1,
      teamId: 'TONE',
      regionId,
      seasonId: crypto.randomUUID(),
      workoutReference: {
        aoId: crypto.randomUUID(),
        localDate: '2026-10-01',
        localStartTime: '05:30',
        timezone: 'UTC',
        offset: '+00:00',
        startAtUtc: now,
      },
      temperatureF: 20,
      pointsPerPax: 2,
      paxUserIds: ['UPAX'],
      sourceQUserIds: ['UQ'],
      status: 'active',
      version: 2,
      scoringPolicyId: crypto.randomUUID(),
      scoringPolicyRevision: 1,
      generationId: 'published',
      createdBy: 'UORIGINAL',
      createdAt: now,
      updatedBy: 'UMODIFIER',
      updatedAt: now,
    },
  };
}

test('compact summary starts collapsed and expands audit details without hiding Modify', () => {
  const state = summaryFixture();
  const summary = renderSummary(state);
  const body = summary.blocks[0];
  assert.equal(body.type, 'section');
  if (body.type === 'section') {
    assert.equal(
      body.text.text,
      '*Yeti Man Entry*\n*AO &lt;test&gt;* · 10-01-2026 · 05:30\n*Temperature*: 20°F (2 points) · Not linked to F3 Nation App\n*PAX*: *<@UPAX>*\nWarning: Unresolved &lt;name&gt;',
    );
  }
  assert.doesNotMatch(JSON.stringify(summary.blocks), /Created by/);
  assert.match(summary.text, /Created by.*UORIGINAL/);
  const expanded = renderSummary(state, { expanded: true, revision: 4 });
  assert.match(JSON.stringify(expanded.blocks), /Created by/);
  assert.match(JSON.stringify(expanded.blocks), /11-01-2026 @ 00:00/);
  assert.doesNotMatch(JSON.stringify(expanded), /Timezone|UTC/);
  for (const message of [summary, expanded]) {
    assert.match(JSON.stringify(message.blocks), /yeti_entry_details/);
    assert.match(JSON.stringify(message.blocks.at(-1)), /yeti_entry_modify/);
  }
  for (const variant of [
    { ...state, locked: true },
    {
      ...state,
      entry: { ...state.entry, status: 'archived' as const, archivedBy: 'UADMIN', archivedAt: now },
    },
  ]) {
    assert.doesNotMatch(JSON.stringify(renderSummary(variant).blocks), /yeti_entry_modify/);
    assert.match(JSON.stringify(renderSummary(variant).blocks), /yeti_entry_details/);
    assert.doesNotMatch(JSON.stringify(renderSummary(variant, { expanded: true })), /Timezone|UTC/);
  }
});

test('large rosters split sections while oversized messages reject before delivery', () => {
  const state = summaryFixture();
  const many = {
    ...state,
    entry: { ...state.entry, paxUserIds: Array.from({ length: 600 }, (_, i) => `U${i}`) },
  };
  const message = renderSummary(many);
  for (const block of message.blocks)
    if (block.type === 'section') assert.ok(block.text.text.length <= 3000);
  assert.throws(
    () => renderSummary({ ...state, warnings: ['x'.repeat(40000)] }),
    /SUMMARY_TOO_LARGE/,
  );
  assert.match(savedConfirmation().text, /Saved; message update pending/);
  assert.match(savedConfirmation(summaryLink('TONE', 'CAO', '123.456')).text, /View entry/);
  assert.equal(savedConfirmation().response_type, 'ephemeral');
});

test('retry classification honors bounded Retry-After and treats other outcomes as unknown', () => {
  assert.equal(retryDelay({ retryAfter: '2' }), 2000);
  assert.equal(retryDelay({ retryAfter: 999 }), 300000);
  for (const error of [null, new Error('timeout'), { retryAfter: 0 }, { retryAfter: 'no' }])
    assert.equal(retryDelay(error), null);
});

function harness() {
  const state = summaryFixture();
  const context = { teamId: 'TONE', regionId, actorUserId: 'UMODIFIER', installationId: 'TONE' };
  let view: MessageView = {
    _id: 'view',
    teamId: 'TONE',
    regionId,
    entryId,
    status: 'idle',
    previous: [],
    version: 0,
  };
  const outcomes: string[] = [];
  const calls: string[] = [];
  let error: unknown;
  let redirectError = false;
  let wait = 0;
  let loadError = false;
  const job: SummaryJob = {
    teamId: 'TONE',
    regionId,
    operationKey: 'job',
    entryId,
    desiredRevision: 1,
    destination: 'COLD',
    kind: 'entry-summary',
    status: 'leased',
    createdAt: now,
    attempts: 1,
  };
  const views = {
    async get() {
      return view;
    },
    async claim() {
      if (view.status !== 'idle') return null;
      view = { ...view, status: 'leased', leaseId: crypto.randomUUID() };
      return { ...view };
    },
    async markSending() {
      view.status = 'sending';
      return true;
    },
    async checkpoint(
      _c: unknown,
      _v: unknown,
      canonical: MessageView['canonical'],
      previous: MessageView['previous'],
      version: number,
      pendingRedirects: MessageView['pendingRedirects'] = [],
      generationId?: string,
    ) {
      Object.assign(view, { canonical, previous, version, pendingRedirects, generationId });
    },
    async release(_c: unknown, original: MessageView, status: MessageView['status']) {
      if (view.leaseId === original.leaseId) {
        view.status = status;
        delete view.leaseId;
      }
    },
  } as unknown as ReturnType<typeof createMessageViews>;
  const delivery = createSummaryDelivery({
    views,
    now: () => now,
    outbox: {
      async deferUnattempted() {
        outcomes.push('pending');
      },
      async claim() {
        return job;
      },
      async finish(_c, _j, status) {
        outcomes.push(status);
      },
    },
    async loadState() {
      if (loadError) throw new Error('setup');
      calls.push('load');
      return state;
    },
    async authorizeDestination(_c, channel, purpose) {
      calls.push(`authorize:${channel}:${purpose}`);
    },
    async deferSlot(_context, until) {
      calls.push(`defer:${until.getTime() - now.getTime()}`);
    },
    async reserveSlot() {
      return wait;
    },
    async slack() {
      return {
        async post(channel, message) {
          calls.push(`post:${channel}:${message.text.includes('2 points')}`);
          if (error) throw error;
          return { channelId: channel, messageTs: '123.456' };
        },
        async update(reference, message) {
          calls.push(`update:${reference.channelId}:${message.text.startsWith('Entry moved')}`);
          if (error) throw error;
          if (redirectError && message.text.startsWith('Entry moved'))
            throw new Error('Historical message unavailable');
        },
      };
    },
  });
  return {
    state,
    context,
    delivery,
    calls,
    outcomes,
    view: () => view,
    setError(value: unknown) {
      error = value;
    },
    setRedirectError(value: boolean) {
      redirectError = value;
    },
    setWait(value: number) {
      wait = value;
    },
    setLoadError() {
      loadError = true;
    },
  };
}

test('delivery reloads current state and destination and refreshes canonical views in place', async () => {
  const h = harness();
  await h.delivery.deliver(h.context, 'job');
  assert.ok(h.calls.includes('post:CAO:true'));
  assert.equal(h.view().version, 2);
  assert.deepEqual(h.outcomes, ['succeeded']);
  await h.delivery.deliver(h.context, 'older-job');
  assert.equal(h.calls.filter((call) => call.startsWith('post')).length, 1);
  assert.ok(h.calls.includes('update:CAO:false'));
  assert.match((await h.delivery.confirmation(h.context, entryId)).text, /View entry/);
});

test('AO relocation checkpoints new canonical and replaces old view with current-entry link', async () => {
  const h = harness();
  h.view().canonical = { channelId: 'COLD', messageTs: '111.222' };
  await h.delivery.deliver(h.context, 'move');
  assert.equal(h.view().canonical?.channelId, 'CAO');
  assert.ok(h.calls.includes('update:COLD:true'));
  assert.equal(h.view().previous.length, 1);
  h.state.channelId = 'CNEXT';
  await h.delivery.deliver(h.context, 'move-again');
  assert.equal(h.view().canonical?.channelId, 'CNEXT');
  assert.equal(h.view().previous.length, 2);
  assert.equal(h.calls.filter((call) => call === 'update:COLD:true').length, 2);
  await h.delivery.deliver(h.context, 'ordinary-edit');
  assert.equal(h.calls.filter((call) => call === 'update:COLD:true').length, 2);
});

test('rate limits retry safely, unknown post outcome blocks blind reposting', async () => {
  const rate = harness();
  rate.setError({ retryAfter: 2 });
  await rate.delivery.deliver(rate.context, 'rate');
  assert.deepEqual(rate.outcomes, ['pending']);
  assert.ok(rate.calls.includes('defer:2000'));
  assert.equal(rate.view().status, 'idle');
  const unknown = harness();
  unknown.setError(new Error('Lost response'));
  await unknown.delivery.deliver(unknown.context, 'uncertain');
  assert.equal(unknown.view().status, 'uncertain');
  assert.deepEqual(unknown.outcomes, ['uncertain']);
  await unknown.delivery.deliver(unknown.context, 'retry');
  assert.equal(unknown.calls.filter((call) => call.startsWith('post')).length, 1);
  assert.match((await unknown.delivery.confirmation(unknown.context, entryId)).text, /pending/);
});

test('preflight failures and installation pacing initiate no remote send', async () => {
  for (const scenario of ['setup', 'rate']) {
    const h = harness();
    if (scenario === 'setup') h.setLoadError();
    if (scenario === 'rate') h.setWait(1100);
    await h.delivery.deliver(h.context, scenario);
    assert.deepEqual(h.outcomes, ['pending']);
    assert.equal(
      h.calls.some((call) => call.startsWith('post') || call.startsWith('update')),
      false,
    );
    assert.equal(h.view().status, 'idle');
    if (scenario === 'setup')
      assert.match(
        (await h.delivery.confirmation(h.context, entryId)).text,
        /Saved; message update pending/,
      );
  }
});

test('summary worker prevents overlapping runs, reports failures and stops cleanly', async (t) => {
  const { startSummaryWorker } = await import(
    '../../../src/modules/entry-capture/summary-delivery.ts'
  );
  t.mock.timers.enable({ apis: ['setInterval'] });
  let calls = 0;
  let errors = 0;
  let release: () => void = () => {};
  const stop = startSummaryWorker(
    async () => {
      calls++;
      if (calls === 1)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      else throw new Error('unavailable');
    },
    () => {
      errors++;
    },
  );
  t.mock.timers.tick(1000);
  assert.equal(calls, 1);
  t.mock.timers.tick(1000);
  assert.equal(calls, 1);
  release();
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1000);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(errors, 1);
  stop();
  t.mock.timers.tick(1000);
  assert.equal(calls, 2);
});

test('failed historical redirect stays retryable without making a known canonical post uncertain', async () => {
  const h = harness();
  h.view().canonical = { channelId: 'COLD', messageTs: '111.222' };
  h.setRedirectError(true);
  await h.delivery.deliver(h.context, 'move');
  assert.equal(h.view().status, 'idle');
  assert.equal(h.view().canonical?.channelId, 'CAO');
  assert.equal(h.view().pendingRedirects?.length, 1);
  assert.deepEqual(h.outcomes, ['pending']);
  h.setRedirectError(false);
  await h.delivery.deliver(h.context, 'retry');
  assert.equal(h.calls.filter((call) => call.startsWith('post')).length, 1);
  assert.deepEqual(h.view().pendingRedirects, []);
  assert.deepEqual(h.outcomes, ['pending', 'succeeded']);
});

test('summary uses concise bold labels, MM-DD-YYYY and region-local audit timestamps across DST', () => {
  const state = summaryFixture();
  state.aoName = 'Colosseum';
  state.warnings = [];
  state.entry.workoutReference = {
    ...state.entry.workoutReference,
    localDate: '2026-11-29',
    localStartTime: '05:31',
    timezone: 'America/Chicago',
  };
  state.entry.createdAt = new Date('2026-11-30T16:14:57.552Z');
  state.entry.updatedAt = new Date('2026-07-01T05:04:03Z');
  const result = renderSummary(state, { expanded: true });
  assert.match(result.text, /\*Colosseum\* · 11-29-2026 · 05:31/);
  assert.match(result.text, /11-30-2026 @ 10:14/);
  assert.match(result.text, /07-01-2026 @ 00:04/);
  assert.doesNotMatch(JSON.stringify(result), /Timezone|America\/Chicago/);
  assert.equal(result.text.includes('Source Qs'), false);
  assert.equal(result.text.includes('/yeti edit'), false);
  assert.equal(state.entry.sourceQUserIds[0], 'UQ');
});

test('same fact version with a new scoring generation requires a summary refresh before a current link is offered', async () => {
  const h = harness();
  await h.delivery.deliver(h.context, 'initial');
  assert.ok(await h.delivery.currentLink(h.context, entryId));
  h.state.entry.generationId = 'new-generation';
  h.state.entry.pointsPerPax = 4;
  assert.equal(await h.delivery.currentLink(h.context, entryId), undefined);
  assert.match((await h.delivery.confirmation(h.context, entryId)).text, /update pending/);
  await h.delivery.deliver(h.context, 'scoring-change');
  assert.equal(h.view().generationId, 'new-generation');
  assert.equal(h.view().version, 2);
  assert.ok(await h.delivery.currentLink(h.context, entryId));
  // A delayed older outbox intent reloads the same newest generation; it cannot roll scores back.
  await h.delivery.deliver(h.context, 'old-save');
  assert.equal(h.view().generationId, 'new-generation');
  assert.equal(h.calls.filter((call) => call.startsWith('post')).length, 1);
});

test('F3 Nation App summaries show exact and rounded weather plus original AO-local time, and avoid unsafe local Modify', () => {
  const state = summaryFixture();
  state.entry = {
    ...state.entry,
    temperatureF: 21,
    temperatureSnapshot: {
      origin: 'f3-nation',
      temperatureF: 20.5,
      scoringTemperatureF: 21,
      roundingRule: 'nearest-integer-half-away-from-zero-v1',
      eventInstanceId: 30,
      regionId: 10,
      aoId: 20,
      fetchedAt: now,
    },
    nationReference: {
      trustedBotUserId: 'UF3',
      eventInstanceId: 30,
      regionId: 10,
      aoId: 20,
      aoName: 'Travel AO',
      localDate: '2026-10-01',
      localStartTime: '00:30',
      timezone: 'America/New_York',
      source: { channelId: 'CAO', messageTs: '1.1' },
      identities: [],
    },
    paxUserIds: [],
  };
  const message = renderSummary(state);
  assert.match(message.text, /20.5°F · scored as 21°F/);
  assert.match(message.text, /AO local start.*10-01-2026 00:30\n/);
  assert.doesNotMatch(JSON.stringify(message), /Timezone|UTC|America\/New_York/);
  assert.match(message.text, /No remaining local attendees/);
  assert.doesNotMatch(JSON.stringify(message.blocks), /yeti_entry_modify/);
});

test('an automatic send suppressed before initiation releases the view without uncertain quarantine or a later replay', async () => {
  const f = harness();
  f.setError(new AutomaticDeliverySuppressed());
  await f.delivery.deliver(f.context, 'job');
  assert.deepEqual(f.outcomes, ['suppressed']);
  assert.equal(f.view().status, 'idle');
});

test('a deferred pre-send transaction conflict retries without consuming an attempt or quarantining the view', async () => {
  const f = harness();
  f.setError(new AutomaticDeliveryDeferred());
  await f.delivery.deliver(f.context, 'deferred');
  assert.equal(f.view().status, 'idle');
  assert.deepEqual(f.outcomes, ['pending']);
  f.setError(undefined);
  await f.delivery.deliver(f.context, 'retry');
  assert.equal(f.view().status, 'idle');
  assert.deepEqual(f.outcomes, ['pending', 'succeeded']);
});

test('entry summaries only explain scoring rounding for fractional temperatures and offer Modify temperature', () => {
  for (const value of [25, -40, 120, 25.5, -0.5]) {
    const state = summaryFixture();
    state.entry.temperatureSnapshot = { origin: 'f3-nation', temperatureF: value } as never;
    state.entry.nationReference = { timezone: 'UTC' } as never;
    const text = JSON.stringify(renderSummary(state));
    if (Number.isInteger(value)) assert.doesNotMatch(text, /scored as/);
    else assert.match(text, /scored as/);
    assert.match(text, /Modify temperature/);
    assert.match(text, /F3 Nation App/);
    assert.doesNotMatch(text, /Review F3 Nation App/);
  }
});
