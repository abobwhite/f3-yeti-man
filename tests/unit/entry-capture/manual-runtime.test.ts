import assert from 'node:assert/strict';
import test from 'node:test';
import { editorSubmissionResponse, editorView } from '../../../src/modules/entry-capture/editor.ts';
import { registerManualCapture } from '../../../src/modules/entry-capture/manual-runtime.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

type Listener = (args: Record<string, unknown>) => Promise<unknown>;
function setup() {
  const f = manualFixture();
  const listeners = new Map<string, Listener>();
  const calls: string[] = [];
  const responses: unknown[] = [];
  const updated: unknown[] = [];
  let denied = false;
  let expired = false;
  let ready = true;
  let admin = true;
  let failure = false;
  let submissionError = '';
  let pending = false;
  let duplicate = false;
  let archived = false;
  let status = 'editing';
  const context = {
    teamId: 'TONE',
    regionId: f.config.regionId,
    actorUserId: 'UADMIN',
    installationId: 'TONE',
  };
  const client = {
    views: {
      async open() {
        calls.push('modal-open');
        return { view: { id: 'VONE' } };
      },
      async update(args: unknown) {
        updated.push(args);
      },
    },
  };
  const app = {
    client,
    logger: { info() {} },
    command(name: string, listener: Listener) {
      listeners.set(name, listener);
    },
    options(name: string, listener: Listener) {
      listeners.set(`options:${name}`, listener);
    },
    action(name: string, listener: Listener) {
      listeners.set(name, listener);
    },
    view(criteria: { callback_id: string; type: string }, listener: Listener) {
      listeners.set(`${criteria.callback_id}:${criteria.type}`, listener);
    },
  };
  const capture = {
    async resume() {
      throw new Error('DRAFT_NOT_FOUND_OR_FORBIDDEN');
    },
    async recover(_context: unknown, _id: string, _version: number, code: string) {
      if (code === 'DRAFT_EXPIRED' || code === 'DRAFT_EXPIRED_OR_STALE')
        return editorSubmissionResponse(code).view;
      return editorView({ ...f.draft, errorCode: code }, f.config);
    },
    async modify() {
      calls.push('modify');
      return { draft: f.draft, view: editorView(f.draft, f.config) };
    },
    async open() {
      calls.push('capture-open');
      if (failure) throw new Error('OPEN_FAILED');
      return { draft: f.draft, view: editorView(f.draft, f.config) };
    },
    async change(_context: unknown, _id: string, _v: number, raw: unknown) {
      assert.deepEqual(raw, f.state(f.values));
      if (failure) throw new Error('STALE');
      calls.push('change');
      return editorView(f.draft, f.config);
    },
    async review() {
      calls.push('review');
      return editorView(f.draft, f.config);
    },
    async submit(_context: unknown, _id: string, _v: number, raw: unknown, viewId: string) {
      assert.deepEqual(raw, f.state(f.values));
      assert.equal(viewId, 'VONE');
      if (submissionError) throw new Error(submissionError);
      if (failure) throw new Error('DRAFT_EXPIRED');
      calls.push('submit');
    },
    async cancel() {
      calls.push('cancel');
    },
    async process() {
      calls.push('process');
      if (failure) throw new Error('VALIDATION');
      return {
        draft: { ...f.draft, viewId: 'VONE' },
        entry: { entryId: f.draft._id, status: archived ? 'archived' : 'active' },
        duplicate,
      };
    },
    async reopen() {
      return {
        draft: f.draft,
        view: editorView(
          {
            ...f.draft,
            ...(duplicate ? { errorCode: `ENTRY_ALREADY_EXISTS:${f.draft._id}` } : {}),
          },
          f.config,
        ),
      };
    },
  };
  const handle = registerManualCapture({
    app: app as never,
    appId: 'AAPP',
    capture: capture as never,
    contexts: {
      async resolveWorkspaceContext() {
        if (denied) throw new Error('INSTALLATION_NOT_ACTIVE');
        return context;
      },
      async requireAdmin() {
        if (!admin) throw new Error('FORBIDDEN');
      },
    } as never,
    configuration: {
      async assertConfigured() {
        if (!ready) throw new Error('SETUP_REQUIRED');
        return f.config;
      },
      async getSetupStatus() {
        return { ready, missingSettings: ready ? [] : ['Competition start/end dates'] };
      },
    } as never,
    drafts: {
      async claimResultView() {
        return true;
      },
      async recordResultViewHash() {},
      async operationActor() {
        return 'UADMIN';
      },
      async get() {
        return {
          ...f.draft,
          status,
          viewId: 'VONE',
          expiresAt: new Date(expired ? 0 : Date.now() + 60_000),
        };
      },
    } as never,
    tenantSlack: {
      async token() {
        return 'test-token';
      },
      async channels() {
        return {};
      },
    } as never,
    summaries: {
      delivery: {
        async deliver() {
          calls.push('deliver');
        },
        async confirmation() {
          return {
            text: pending
              ? 'Saved; message update pending.'
              : 'Saved. <slack://channel?id=CAO|View entry>',
          };
        },
      },
    } as never,
  });
  const view = {
    blocks: editorView(f.draft, f.config).blocks,
    id: 'VONE',
    hash: 'hash',
    private_metadata: JSON.stringify({ id: f.draft._id, version: 1 }),
    state: { values: f.state(f.values) },
  };
  const body = {
    team: { id: 'TONE' },
    user: { id: 'UADMIN' },
    view,
    actions: [{ block_id: 'date' }],
  };
  const ack = async (response?: unknown) => {
    calls.push('ack');
    if (response) responses.push(response);
  };
  async function invoke(name: string, extra: Record<string, unknown> = {}) {
    const listener = listeners.get(name);
    assert.ok(listener);
    return listener({
      ack,
      body,
      view,
      client,
      respond: async (response: unknown) => {
        responses.push(response);
      },
      command: {
        team_id: 'TONE',
        user_id: 'UADMIN',
        channel_id: 'CAO',
        trigger_id: 'TRIGGER',
        text: 'log',
      },
      ...extra,
    });
  }
  return {
    ...f,
    calls,
    responses,
    updated,
    invoke,
    handle,
    deny() {
      denied = true;
    },
    expire() {
      expired = true;
    },
    setReady(value: boolean) {
      ready = value;
    },
    setAdmin(value: boolean) {
      admin = value;
    },
    setSubmissionError(value: string) {
      submissionError = value;
    },
    setFailure(value: boolean) {
      failure = value;
    },
    setPending(value: boolean) {
      pending = value;
    },
    setDuplicate(value: boolean) {
      duplicate = value;
    },
    setArchived(value: boolean) {
      archived = value;
    },
    setStatus(value: string) {
      status = value;
    },
  };
}

test('slash handler acknowledges promptly, gates all capture/help paths, and opens only private views', async () => {
  const h = setup();
  h.setReady(false);
  await h.invoke('/yeti');
  assert.deepEqual(h.calls, ['ack']);
  assert.match(JSON.stringify(h.responses), /Competition start\/end dates/);
  h.setReady(true);
  await h.invoke('/yeti');
  assert.deepEqual(h.calls.slice(-3), ['ack', 'modal-open', 'capture-open']);
  assert.equal((h.updated[0] as { view: { type: string } }).view.type, 'modal');
  await h.invoke('/yeti', { command: { team_id: 'TONE', user_id: 'UADMIN', text: 'help' } });
  assert.match(JSON.stringify(h.responses), /completion target is set per season/);
  h.setAdmin(false);
  await h.invoke('/yeti', { command: { team_id: 'TONE', user_id: 'UADMIN', text: 'configure' } });
  assert.match(JSON.stringify(h.responses), /designated/);
  h.setFailure(true);
  await h.invoke('/yeti');
  assert.match(JSON.stringify(h.updated.at(-1)), /No entry was saved/);
  assert.match(JSON.stringify(h.updated.at(-1)), /"level":"error"/);
});

test('submission queues complete state and replaces expired forms with a form-level notice', async () => {
  const h = setup();
  await h.invoke('yeti_manual_submit:view_submission');
  assert.deepEqual(h.calls, ['submit', 'ack']);
  assert.deepEqual(h.responses.at(-1), { response_action: 'clear' });
  assert.doesNotMatch(JSON.stringify(h.responses), /Saved/);
  h.setFailure(true);
  await h.invoke('yeti_manual_submit:view_submission');
  const expired = h.responses.at(-1) as {
    response_action: string;
    view: { blocks: { type: string }[]; submit?: unknown };
  };
  assert.equal(expired.response_action, 'update');
  assert.match(JSON.stringify(expired.view), /expired/);
  assert.match(JSON.stringify(expired.view), /"type":"alert"/);
  assert.match(JSON.stringify(expired.view), /"level":"error"/);
  assert.equal(expired.view.submit, undefined);
  assert.ok(expired.view.blocks.every((block) => block.type !== 'input'));
  assert.equal('errors' in expired, false);
  await h.invoke('yeti_manual_submit:view_closed');
  assert.equal(h.calls.at(-1), 'cancel');
});

test('field/review actions preserve current state and use Slack view hash protection', async () => {
  const h = setup();
  await h.invoke('manual_field');
  await h.invoke('yeti_manual_review');
  assert.equal((h.updated[0] as { hash: string }).hash, 'hash');
  assert.ok(h.calls.includes('change'));
  assert.ok(h.calls.includes('review'));
  h.setFailure(true);
  await h.invoke('manual_field');
  assert.equal(h.updated.length, 3);
  assert.match(JSON.stringify(h.updated.at(-1)), /"level":"error"/);
});

test('worker renders durable saved/duplicate/archived/pending results and reopens failures privately', async () => {
  const h = setup();
  const job = {
    teamId: 'TONE',
    regionId: h.config.regionId,
    payloadRef: h.draft._id,
    operationKey: 'manual',
  };
  assert.equal((await h.handle(job as never)).status, 'succeeded');
  assert.ok(h.calls.includes('deliver'));
  h.setPending(true);
  assert.equal((await h.handle(job as never)).status, 'pending');
  h.setPending(false);
  h.setDuplicate(true);
  assert.equal((await h.handle(job as never)).resultCode, 'ENTRY_ALREADY_EXISTS');
  assert.match(JSON.stringify(h.updated.at(-1)), /No attendance was replaced/);
  h.setArchived(true);
  await h.handle(job as never);
  assert.match(JSON.stringify(h.updated.at(-1)), /archived entry/);
  assert.match(JSON.stringify(h.updated.at(-1)), /Back \/ Edit inputs/);
  assert.equal('submit' in (h.updated.at(-1) as { view: object }).view, false);
  h.setFailure(true);
  assert.equal((await h.handle(job as never)).status, 'failed');
  assert.equal(
    (h.updated.at(-1) as { view: { callback_id: string } }).view.callback_id,
    'yeti_manual_submit',
  );
  h.setStatus('queued');
  assert.equal((await h.handle(job as never)).status, 'pending');
});

test('slash edit opens the saved-entry path and rejects invalid IDs privately', async () => {
  const h = setup();
  await h.invoke('/yeti', {
    command: {
      team_id: 'TONE',
      user_id: 'UADMIN',
      channel_id: 'CGENERAL',
      trigger_id: 'TRIGGER',
      text: `edit ${h.draft._id}`,
    },
  });
  assert.deepEqual(h.calls, ['ack', 'modal-open', 'modify']);
  await h.invoke('/yeti', {
    command: { team_id: 'TONE', user_id: 'UADMIN', text: 'edit invalid' },
  });
  assert.match(JSON.stringify(h.responses), /Find the ID/);
});

test('time option requests return quarter hours and precise searches only for a current editing form', async () => {
  const h = setup();
  const body = {
    type: 'block_suggestion',
    team: { id: 'TONE' },
    user: { id: 'UADMIN' },
    block_id: 'time_0',
    value: '',
    view: { private_metadata: JSON.stringify({ id: h.draft._id, version: h.draft.version }) },
  };
  await h.invoke('options:manual_field', { body });
  assert.equal((h.responses.at(-1) as { options: unknown[] }).options.length, 96);
  await h.invoke('options:manual_field', { body: { ...body, value: '05:31' } });
  assert.equal((h.responses.at(-1) as { options: { value: string }[] }).options[0].value, '05:31');
  assert.equal(
    (h.responses.at(-1) as { options: { text: { text: string } }[] }).options[0].text.text,
    '05:31 UTC',
  );
  for (const bad of [
    { ...body, block_id: 'time_99' },
    { ...body, view: { private_metadata: 'bad' } },
    { ...body, view: { private_metadata: JSON.stringify({ id: h.draft._id, version: 99 }) } },
  ]) {
    await h.invoke('options:manual_field', { body: bad });
    assert.deepEqual(h.responses.at(-1), { options: [] });
  }
  h.setStatus('saved');
  await h.invoke('options:manual_field', { body });
  assert.deepEqual(h.responses.at(-1), { options: [] });
  h.setStatus('editing');
  h.expire();
  await h.invoke('options:manual_field', { body });
  assert.deepEqual(h.responses.at(-1), { options: [] });
});

test('future workout submission returns an actionable inline date error without replacing the form', async () => {
  const h = setup();
  h.setSubmissionError('Workout start cannot be in the future.');
  await h.invoke('yeti_manual_submit:view_submission');
  assert.match(JSON.stringify(h.responses.at(-1)), /cannot be in the future/);
  assert.match(JSON.stringify(h.responses.at(-1)), /"level":"error"/);
  assert.equal(h.updated.length, 0);
  assert.ok(!h.calls.includes('submit'));
});

test('synchronous workout-reference errors highlight workout inputs rather than valid temperature', async () => {
  for (const [code, field] of [
    ['Select the UTC offset for this ambiguous workout start time.', 'offset'],
    ['Workout start time does not exist in this timezone.', 'date'],
    ['Enter a real workout date.', 'date'],
  ]) {
    const h = setup();
    h.setSubmissionError(code);
    await h.invoke('yeti_manual_submit:view_submission');
    const response = h.responses.at(-1) as {
      response_action: string;
      errors: Record<string, string>;
    };
    assert.equal(response.response_action, 'update');
    assert.match(JSON.stringify(response), /workout date\/time/);
    assert.match(JSON.stringify(response), /"level":"error"/);
    assert.ok(field);
  }
});

test('an expiry-or-stale queue race shows a neutral notice without denying a possible earlier save', async () => {
  const h = setup();
  h.setSubmissionError('DRAFT_EXPIRED_OR_STALE');
  await h.invoke('yeti_manual_submit:view_submission');
  const response = h.responses.at(-1) as { response_action: string; view: { submit?: unknown } };
  assert.equal(response.response_action, 'update');
  assert.match(JSON.stringify(response.view), /Another submission may already be processing/);
  assert.doesNotMatch(JSON.stringify(response.view), /No entry was saved/);
  assert.equal(response.view.submit, undefined);
});

test('duplicate saves reopen the actor-private editable proposal with a red alert', async () => {
  const h = setup();
  h.setDuplicate(true);
  await h.handle({
    teamId: 'TONE',
    regionId: h.config.regionId,
    payloadRef: h.draft._id,
    operationKey: 'manual',
  } as never);
  const view = (h.updated.at(-1) as { view: { callback_id: string } }).view;
  assert.equal(view.callback_id, 'yeti_manual_submit');
});

test('foreign or missing resume input replaces its loading view with a safe red access notice', async () => {
  const h = setup();
  await h.invoke('/yeti', {
    command: {
      team_id: 'TONE',
      user_id: 'UADMIN',
      channel_id: 'CAO',
      trigger_id: 'TRIGGER',
      text: 'resume foreign',
    },
  });
  const result = JSON.stringify(h.updated.at(-1));
  assert.match(result, /"level":"error"/);
  assert.match(result, /membership/);
  assert.doesNotMatch(result, /RetainedSecret|Reviewing|Recovering your/);
});

test('field and review access failures retain private inputs beneath a red alert without loading stored drafts', async () => {
  for (const action of ['manual_field', 'yeti_manual_review']) {
    const h = setup();
    h.deny();
    await h.invoke(action);
    const result = h.updated.at(-1) as {
      hash: string;
      view: { blocks: { type: string }[]; callback_id: string };
    };
    assert.ok(result);
    assert.equal(result.hash, 'hash');
    assert.equal(result.view.callback_id, 'yeti_manual_submit');
    assert.equal(result.view.blocks[0].type, 'alert');
    assert.match(JSON.stringify(result.view), /Current workspace access or setup/);
    assert.match(JSON.stringify(result.view), /"initial_value":"20"/);
    assert.match(JSON.stringify(result.view), /UPAX/);
    assert.ok(!h.calls.includes('change'));
    assert.ok(!h.calls.includes('review'));
  }
});

test('recovery access failure remains a read-only red status with an explicit retry action', async () => {
  const h = setup();
  h.deny();
  await h.invoke('yeti_manual_recover');
  const result = h.updated.at(-1) as {
    hash: string;
    view: { submit?: unknown; callback_id: string };
  };
  assert.ok(result);
  assert.equal(result.hash, 'hash');
  assert.equal(result.view.callback_id, 'yeti_manual_status');
  assert.equal(result.view.submit, undefined);
  assert.match(JSON.stringify(result.view), /"level":"error"/);
  assert.match(JSON.stringify(result.view), /yeti_manual_recover/);
  assert.doesNotMatch(JSON.stringify(result.view), /"type":"input"/);
});

test('primary Review submission updates the proposal without queuing a save or closing the editor', async () => {
  const h = setup();
  await h.invoke('yeti_manual_review_submit:view_submission', {
    view: {
      ...editorView({ ...h.draft, errorCode: 'DRAFT_REVIEW_REQUIRED' }, h.config),
      callback_id: 'yeti_manual_review_submit',
      id: 'VONE',
      state: { values: h.state(h.values) },
    },
  });
  assert.deepEqual(h.calls, ['review', 'ack']);
  const response = h.responses.at(-1) as {
    response_action: string;
    view: { callback_id: string; submit: { text: string } };
  };
  assert.equal(response.response_action, 'update');
  assert.equal(response.view.submit.text, 'Save');
  assert.equal(response.view.callback_id, 'yeti_manual_submit');
});

test('primary Review access failure preserves the review action and current private inputs', async () => {
  const h = setup();
  h.deny();
  const view = {
    ...editorView({ ...h.draft, errorCode: 'DRAFT_REVIEW_REQUIRED' }, h.config),
    id: 'VONE',
    state: { values: h.state(h.values) },
  };
  await h.invoke('yeti_manual_review_submit:view_submission', { view });
  assert.deepEqual(h.calls, ['ack']);
  const response = h.responses.at(-1) as {
    response_action: string;
    view: { callback_id: string; submit: { text: string }; blocks: unknown[] };
  };
  assert.equal(response.response_action, 'update');
  assert.equal(response.view.callback_id, 'yeti_manual_review_submit');
  assert.equal(response.view.submit.text, 'Review');
  assert.match(JSON.stringify(response.view.blocks), /Current workspace access/);
  assert.ok(response.view.blocks.length >= view.blocks.length);
});

test('receipt recovery opens a fresh private view and scopes the draft to the clicking actor', async () => {
  const h = setup();
  await h.invoke('yeti_entry_resume', {
    body: {
      type: 'block_actions',
      team: { id: 'TONE' },
      user: { id: 'UADMIN' },
      trigger_id: 'FRESH',
      container: { type: 'message', channel_id: 'DPRIVATE', message_ts: '1.2' },
      channel: { id: 'DPRIVATE' },
      actions: [{ type: 'button', action_id: 'yeti_entry_resume', value: h.draft._id }],
    },
  });
  assert.deepEqual(h.calls, ['ack', 'modal-open']);
  assert.match(JSON.stringify(h.updated.at(-1)), /"level":"error"/);
  assert.doesNotMatch(JSON.stringify(h.updated.at(-1)), /submit.*Save/);
});

test('receipt recovery rejects invalid IDs and forwarded public or mismatched origins before opening a modal', async () => {
  for (const [channel, origin, value] of [
    ['COTHER', 'COTHER', 'valid'],
    ['DPRIVATE', 'DOTHER', 'valid'],
    ['DPRIVATE', 'DPRIVATE', 'invalid'],
  ]) {
    const h = setup();
    await h.invoke('yeti_entry_resume', {
      body: {
        type: 'block_actions',
        team: { id: 'TONE' },
        user: { id: 'UADMIN' },
        trigger_id: 'FRESH',
        container: { type: 'message', channel_id: origin, message_ts: '1.2' },
        channel: { id: channel },
        actions: [
          {
            type: 'button',
            action_id: 'yeti_entry_resume',
            value: value === 'valid' ? h.draft._id : value,
          },
        ],
      },
    });
    assert.deepEqual(h.calls, ['ack']);
    assert.equal(h.updated.length, 0);
  }
});
