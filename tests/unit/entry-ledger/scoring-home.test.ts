import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parsePolicyLines,
  registerScoringHomeRuntime,
  scoringOperationView,
  scoringPreviewView,
  scoringProposalForm,
  scoringProposalNotice,
  scoringProposalView,
  seasonScoringPreviewView,
  seasonScoringProgressView,
} from '../../../src/modules/entry-ledger/scoring-home.ts';
import type { ScoringPreview } from '../../../src/modules/entry-ledger/scoring-preview-repository.ts';

const id = '00000000-0000-4000-8000-000000000001';
const bands = [{ minF: -40, maxF: 120, points: 4 }];
function preview(): ScoringPreview {
  const metric = (userId: string) => ({ userId, points: 4, days: 1, rank: 1, patch: false });
  return {
    _id: id,
    teamId: 'TONE',
    regionId: id,
    actorUserId: 'UADMIN',
    createdAt: new Date('2026-11-30T12:00:00Z'),
    expiresAt: new Date('2026-11-30T12:15:00Z'),
    policy: {
      _id: id,
      teamId: 'TONE',
      regionId: id,
      revision: 2,
      bands,
      authorUserId: 'UADMIN',
      createdAt: new Date(),
      basePolicyId: id,
      basePolicyRevision: 1,
    },
    configurationRevision: 1,
    factsHash: '0'.repeat(64),
    status: 'proposed',
    oldBands: bands,
    seasons: [
      {
        seasonId: id,
        selector: 'test',
        version: 1,
        impact: {
          retainedEntries: 1,
          activeEntries: 1,
          oldTotal: 4,
          newTotal: 4,
          entries: [{ entryId: id, status: 'archived', oldPoints: 4, newPoints: 0 }],
          pax: Array.from({ length: 30 }, (_, i) => {
            const row = metric(`UPAX${i}`);
            return { userId: row.userId, before: row, after: { ...row, points: 40, patch: true } };
          }),
          aos: [{ aoId: 'ao', oldPoints: 4, newPoints: 40, oldRank: 2, newRank: 1 }],
        },
      },
    ],
    excludedLockedSeasons: [{ seasonId: id, selector: 'locked', retainedEntries: 7 }],
  };
}

test('scoring proposal supports every accepted temperature as a distinct band with safe integer points', () => {
  const all = Array.from({ length: 161 }, (_, i) => ({
    minF: i - 40,
    maxF: i - 40,
    points: Number.MAX_SAFE_INTEGER,
  }));
  const view = scoringProposalView(9, all);
  assert.deepEqual(JSON.parse(view.private_metadata), { revision: 9 });
  const inputs = view.blocks.filter((b) => b.type === 'input');
  assert.equal(inputs.length, 3);
  const text = inputs
    .map((b) => {
      assert.equal(b.element.max_length, 3000);
      assert.ok((b.element.initial_value ?? '').length <= 3000);
      return b.element.initial_value ?? '';
    })
    .filter(Boolean)
    .join('\n');
  assert.deepEqual(parsePolicyLines(text), all);
  assert.equal(inputs[0].optional, false);
  assert.ok(inputs.slice(1).every((b) => b.optional));
});

test('policy line parser preserves arbitrary whole values and rejects malformed lines', () => {
  assert.deepEqual(parsePolicyLines(' -40, 0, 0\n1, +120, 7 '), [
    { minF: -40, maxF: 0, points: 0 },
    { minF: 1, maxF: 120, points: 7 },
  ]);
  for (const input of ['', 'a, 1, 2', '1.5, 2, 4', '1,2', '1,2,3,4', '1,2,3\n\n4,5,6'])
    assert.throws(() => parsePolicyLines(input), /whole numbers/);
});

test('unified impact exposes every participant, AO rank, archived entry and locked exclusion', () => {
  const p = preview();
  let page = 0;
  const content: string[] = [];
  for (;;) {
    const view = scoringPreviewView(p, page);
    assert.ok(view.blocks.length < 100);
    assert.equal(view.private_metadata, id);
    for (const block of view.blocks.filter((b) => b.type === 'actions')) {
      const ids = block.elements.flatMap((e) => ('action_id' in e ? [e.action_id] : []));
      assert.equal(new Set(ids).size, ids.length, 'action IDs must be unique within a Slack block');
    }
    content.push(...view.blocks.flatMap((b) => (b.type === 'section' ? [b.text?.text ?? ''] : [])));
    const next = view.blocks
      .flatMap((b) => (b.type === 'actions' ? b.elements : []))
      .find((e) => e.type === 'button' && e.text.text === 'Next');
    if (next?.type !== 'button') break;
    const value = JSON.parse(next.value ?? '');
    assert.equal(value.id, id);
    assert.equal(value.page, page + 1);
    page++;
    assert.ok(page < 20);
  }
  const all = content.join('\n');
  assert.match(all, /UPAX29/);
  assert.match(all, /AO ao: points 4 → 40; rank 2 → 1/);
  assert.match(all, /archived/);
  assert.match(all, /Excluded locked season locked/);
  assert.match(all, /PROPOSED ONLY/);
  assert.ok(!all.includes('Showing 10'));
  assert.doesNotMatch(
    JSON.stringify(scoringPreviewView(p, -1)),
    /Impact page|Previous|"text":"Next"/,
  );
});

type Handler = (args: Record<string, unknown>) => Promise<void>;
function scopedPreview(): ScoringPreview {
  return {
    ...preview(),
    seasonId: id,
    seasonLabel: 'Winter & cold',
    seasonStartDate: '2026-12-01',
    seasonEndDate: '2027-02-28',
    editorDraftId: id,
    aoLabels: { ao: 'The Forge' },
  };
}
function runtime(
  reviewed = false,
  operation?: Parameters<typeof scoringOperationView>[0],
  scoped = false,
) {
  const handlers: { key: string | RegExp; handler: Handler }[] = [];
  const calls: string[] = [],
    updates: unknown[] = [],
    opened: unknown[] = [],
    acknowledgements: unknown[] = [],
    activations: unknown[] = [],
    resumes: unknown[] = [],
    operationLookups: string[] = [];
  let denied = false,
    stale = false;
  const c = { teamId: 'TONE', regionId: id, actorUserId: 'UADMIN', installationId: 'TONE' };
  const client = {
    views: {
      open: async (args: unknown) => {
        calls.push('open');
        opened.push(args);
        return { view: { id: 'VONE' } };
      },
      update: async (args: unknown) => {
        calls.push('update');
        updates.push(args);
      },
    },
  };
  registerScoringHomeRuntime({
    app: {
      action: (key: string | RegExp, handler: Handler) => handlers.push({ key, handler }),
      view: (key: string | { type: string }, handler: Handler) =>
        handlers.push({ key: typeof key === 'string' ? key : key.type, handler }),
      logger: { info: () => calls.push('info') },
    } as never,
    appId: 'AAPP',
    contexts: {
      resolveWorkspaceContext: async (value: unknown) => {
        calls.push('resolve');
        assert.deepEqual(value, { teamId: 'TONE', actorUserId: 'UADMIN', appId: 'AAPP' });
        return c;
      },
      requireAdmin: async () => {
        calls.push('authorize');
        if (denied) throw new Error('NOT_FOUND_OR_FORBIDDEN');
      },
    } as never,
    configuration: {
      rawConfiguration: async () => {
        calls.push('configuration');
        return { revision: 1, scoringBands: bands };
      },
    } as never,
    activation: {
      queueActivation: async (_c, input) => {
        calls.push('queue-activation');
        activations.push(input);
      },
      queueResume: async (_c, input) => {
        calls.push('queue-resume');
        resumes.push(input);
      },
      operation: async (_c, requestedId) => {
        calls.push('exact-operation');
        operationLookups.push(requestedId);
        assert.ok(operation);
        assert.equal(requestedId, operation._id);
        return operation;
      },
      latestOperation: async () => {
        calls.push('latest-operation');
        return operation
          ? {
              ...operation,
              _id: '00000000-0000-4000-8000-000000000099',
              seasonLabel: 'Unrelated newer season',
            }
          : undefined;
      },
    },
    jobs: {
      queueProposal: async () => {
        calls.push('queue-proposal');
      },
      queueReview: async (_c: unknown, input: { previewId: string; requestId: string }) => {
        calls.push('queue-review');
        assert.equal(input.previewId, id);
        assert.equal(input.requestId, 'review:VONE');
      },
    } as never,
    scoring: {
      inspect: async (_c: unknown, value: string) => {
        calls.push('inspect');
        assert.equal(value, id);
        if (stale || denied) throw new Error('SCORING_PREVIEW_STALE');
        return {
          ...(scoped ? scopedPreview() : preview()),
          status: reviewed ? 'reviewed' : 'proposed',
        };
      },
      cancel: async (_c: unknown, value: string) => {
        calls.push('cancel');
        assert.equal(value, id);
        if (stale) throw new Error('SCORING_PREVIEW_STALE');
      },
    } as never,
    discardEditor: async (_c, previewId, viewId) => {
      calls.push('discard-editor');
      assert.equal(previewId, id);
      assert.equal(viewId, 'VONE');
    },
    returnToEditor: async (_c, draftId, viewId) => {
      calls.push('return-editor');
      assert.equal(draftId, id);
      assert.equal(viewId, 'VONE');
      return {
        type: 'modal',
        title: { type: 'plain_text', text: 'Shared editor' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [],
      };
    },
  });
  const body = {
    team: { id: 'TONE' },
    user: { id: 'UADMIN' },
    trigger_id: 'TRIGGER',
    actions: [{ value: JSON.stringify({ id, page: 1 }) }],
    view: { id: 'VONE', hash: 'hash', private_metadata: id },
  };
  const view = {
    id: 'VONE',
    private_metadata: JSON.stringify({ revision: 1 }),
    state: { values: { bands0: { value: { value: '-40, 120, 4' } } } },
  };
  async function run(key: string, extra: Record<string, unknown> = {}) {
    const match = handlers.find((item) =>
      typeof item.key === 'string' ? item.key === key : item.key.test(key),
    );
    assert.ok(match, key);
    await match.handler({
      body,
      view,
      client,
      ack: async (value: unknown) => {
        calls.push('ack');
        acknowledgements.push(value);
      },
      ...extra,
    });
  }
  return {
    calls,
    updates,
    opened,
    acknowledgements,
    activations,
    resumes,
    operationLookups,
    body,
    view,
    run,
    deny: () => {
      denied = true;
    },
    stale: () => {
      stale = true;
    },
  };
}

test('obsolete regional open/latest/status actions redirect to season Modify without loading or mutating policy', async () => {
  for (const action of ['yeti_scoring_open', 'yeti_scoring_latest', 'yeti_scoring_status']) {
    const f = runtime();
    await f.run(action);
    assert.deepEqual(f.calls, ['ack', 'open']);
    assert.match(JSON.stringify(f.opened), /affected season.*Modify editor/);
    assert.equal(f.updates.length, 0);
    const missing = runtime();
    await missing.run(action, { body: {} });
    assert.deepEqual(missing.calls, ['ack']);
  }
});

test('an obsolete regional form cannot queue a proposal, including malformed or stale input', async () => {
  for (const private_metadata of [JSON.stringify({ revision: 1 }), 'bad']) {
    const f = runtime();
    await f.run('yeti_scoring_propose', { view: { ...f.view, private_metadata } });
    assert.deepEqual(f.calls, ['ack']);
    assert.match(JSON.stringify(f.acknowledgements.at(-1)), /regional scoring form is obsolete/);
    assert.match(JSON.stringify(f.acknowledgements.at(-1)), /applied scores are unchanged/);
  }
});

test('legacy pagination refreshes complete current previews, binds view updates and replaces stale views privately', async () => {
  const f = runtime();
  await f.run('yeti_scoring_page');
  assert.ok(f.calls.indexOf('ack') < f.calls.indexOf('inspect'));
  assert.match(JSON.stringify(f.updates), /UPAX29/);
  assert.doesNotMatch(JSON.stringify(f.updates), /Impact page/);
  assert.match(JSON.stringify(f.updates), /hash/);
  const g = runtime();
  g.stale();
  await g.run('yeti_scoring_page');
  assert.match(JSON.stringify(g.updates), /changed or expired/);
  const h = runtime();
  await h.run('yeti_scoring_page', { body: { ...h.body, actions: [{ value: 'bad' }] } });
  assert.equal(h.calls.includes('inspect'), false);
  const k = runtime();
  await k.run('yeti_scoring_page', { body: {} });
  assert.deepEqual(k.calls, ['ack']);
});

test('persisted legacy review still queues safely and Cancel does not activate a policy', async () => {
  const f = runtime();
  await f.run('yeti_scoring_review', { view: { ...f.view, private_metadata: id } });
  assert.deepEqual(f.calls, ['resolve', 'inspect', 'queue-review', 'ack']);
  assert.deepEqual(f.acknowledgements.at(-1), { response_action: 'clear' });
  const stale = runtime();
  stale.stale();
  await stale.run('yeti_scoring_review', { view: { ...stale.view, private_metadata: id } });
  assert.match(JSON.stringify(stale.acknowledgements), /Could not queue/);
  const cancelled = runtime();
  await cancelled.run('view_closed', { view: { ...cancelled.view, private_metadata: id } });
  assert.deepEqual(cancelled.calls, ['ack', 'resolve', 'cancel', 'discard-editor']);
  assert.equal(cancelled.calls.includes('queue-activation'), false);
  const oldClose = runtime();
  oldClose.stale();
  await oldClose.run('view_closed', { view: { ...oldClose.view, private_metadata: id } });
  assert.deepEqual(oldClose.calls, ['ack', 'resolve', 'cancel', 'info']);
});

test('persisted raw proposal rendering keeps chunks verbatim for decoding and diagnostic recovery', () => {
  const chunks = [' -40, 0, 5 ', ' 2, 120, 0 ', ''];
  const form = scoringProposalForm(
    1,
    chunks,
    scoringProposalNotice(new RangeError('Scoring bands leave a gap from 1°F to 1°F.')),
  );
  assert.deepEqual(
    form.blocks.filter((b) => b.type === 'input').map((b) => b.element.initial_value ?? ''),
    chunks,
  );
  assert.deepEqual(JSON.parse(form.private_metadata), { revision: 1 });
  assert.match(JSON.stringify(form), /Scoring bands leave a gap from 1°F to 1°F/);
});

test('policy errors expose safe validation details and friendly refresh/access guidance without leaking internals', () => {
  for (const message of [
    'Scoring bands overlap at 0°F.',
    'A scoring band has reversed bounds.',
    'Scoring total exceeds safe integer limits.',
  ])
    assert.ok(scoringProposalNotice(new RangeError(message)).includes(message));
  assert.match(
    scoringProposalNotice(new Error('CONFIGURATION_REVISION_CONFLICT')),
    /changed|reopen/i,
  );
  assert.match(scoringProposalNotice(new Error('NOT_FOUND_OR_FORBIDDEN')), /admin/i);
  assert.ok(
    scoringProposalNotice(new RangeError(`Scoring bands overlap at ${'1'.repeat(1000)}°F.`))
      .length < 500,
  );
  assert.equal(
    scoringProposalNotice(new RangeError('sensitive transport data')).includes('sensitive'),
    false,
  );
  assert.equal(
    scoringProposalNotice(new Error('sensitive transport data')).includes('sensitive'),
    false,
  );
  const form = scoringProposalForm(
    2,
    ['-40, 0, 5', '1, 120, 0', ''],
    scoringProposalNotice(new RangeError('Scoring bands overlap at 0°F.')),
  );
  assert.equal(form.blocks.filter((b) => b.type === 'input').length, 3);
  assert.ok(form.blocks.some((b) => b.type === 'alert'));
});

test('reviewed proposal requires an explicit reason and queues activation without changing the remote modal', async () => {
  const f = runtime(true);
  await f.run('yeti_scoring_review', { view: { ...f.view, private_metadata: id } });
  assert.equal(f.calls.includes('queue-activation'), false);
  assert.match(JSON.stringify(f.acknowledgements.at(-1)), /Enter a reason/);
  await f.run('yeti_scoring_review', {
    view: {
      ...f.view,
      private_metadata: id,
      state: { values: { reason: { value: { value: 'New points' } } } },
    },
  });
  assert.ok(f.calls.includes('queue-activation'));
  assert.deepEqual(f.acknowledgements.at(-1), { response_action: 'clear' });
  assert.equal(f.updates.length, 0);
  const view = scoringPreviewView({ ...preview(), status: 'reviewed' });
  assert.equal(view.submit.text, 'Confirm and apply');
  assert.ok(view.blocks.some((block) => block.type === 'input' && block.block_id === 'reason'));
});

test('operation view distinguishes desired and applied policies, lists every season and limits retries', () => {
  const operation = {
    _id: id,
    status: 'error',
    publishedPolicyRevision: 1,
    desiredPolicy: { revision: 2 },
    retryCount: 0,
    seasons: Array.from({ length: 25 }, (_, index) => ({
      seasonId: `season-${index}`,
      expectedCount: 10,
      stagedCount: index,
      status: 'pending',
    })),
  };
  const render = (value: unknown, page = 0) =>
    JSON.stringify(scoringOperationView(value as never, page));
  assert.match(render(operation), /Applied regional policy: revision 1/);
  assert.match(render(operation), /Desired policy: revision 2/);
  assert.match(render(operation), /yeti_scoring_retry/);
  assert.match(render(operation, 2), /season-24/);
  assert.doesNotMatch(render({ ...operation, retryCount: 5 }), /yeti_scoring_retry/);
  assert.match(render({ ...operation, status: 'staging', retryCount: 5 }), /Resume processing/);
  assert.match(render({ ...operation, status: 'staged' }), /Resume processing/);
  assert.match(render({ ...operation, status: 'publishing' }), /Resume processing/);
  const complete = render({ ...operation, status: 'completed' });
  assert.match(complete, /Applied regional policy: revision 2/);
  assert.doesNotMatch(complete, /yeti_scoring_retry/);
  assert.match(complete, /review the current policy/);
});

test('retry resumes and renders the exact operation even when another season has a newer update', async () => {
  const operation = {
    _id: id,
    version: 3,
    status: 'error',
    seasonId: id,
    seasonLabel: 'Winter',
    seasonStartDate: '2026-12-01',
    seasonEndDate: '2027-02-28',
    publishedPolicyRevision: 1,
    desiredPolicy: { revision: 2 },
    retryCount: 0,
    seasons: [],
  } as never;
  const f = runtime(false, operation);
  await f.run('yeti_scoring_retry', {
    body: {
      ...f.body,
      actions: [
        {
          action_id: 'yeti_scoring_retry',
          value: JSON.stringify({ id, version: 3, requestId: id }),
        },
      ],
    },
  });
  assert.deepEqual(f.operationLookups, [id]);
  assert.equal(f.calls.includes('latest-operation'), false);
  assert.deepEqual(f.resumes, [
    { requestId: `resume:VONE:${id}:3:${id}`, operationId: id, viewId: 'VONE' },
  ]);
  assert.match(JSON.stringify(f.updates.at(-1)), /Winter/);
  assert.doesNotMatch(JSON.stringify(f.updates.at(-1)), /Unrelated newer season/);
  assert.match(JSON.stringify(f.updates.at(-1)), /hash/);
  const denied = runtime(false, operation);
  denied.deny();
  await denied.run('yeti_scoring_retry', {
    body: {
      ...denied.body,
      actions: [
        {
          action_id: 'yeti_scoring_retry',
          value: JSON.stringify({ id, version: 3, requestId: id }),
        },
      ],
    },
  });
  assert.equal(denied.calls.includes('queue-resume'), false);
  assert.equal(denied.operationLookups.length, 0);
});

test('unified season impact identifies readable context, before/after ranges, all PAX and named AOs', () => {
  const p = scopedPreview();
  const first = seasonScoringPreviewView(p);
  const metadata = JSON.parse(first.private_metadata);
  assert.equal(metadata.id, id);
  assert.equal(metadata.pages, 1);
  assert.equal(first.submit.text, 'Apply changes');
  assert.ok(first.blocks.some((block) => block.type === 'input'));
  const content = Array.from({ length: metadata.pages }, (_, page) =>
    JSON.stringify(seasonScoringPreviewView(p, page)),
  ).join('\n');
  assert.match(content, /Winter &amp; cold/);
  assert.match(content, /12-01-2026.*02-28-2027/);
  assert.match(content, /Before/);
  assert.match(content, /After/);
  assert.match(content, /UPAX29/);
  assert.match(content, /The Forge/);
  assert.match(content, /Qualifying days/);
  assert.match(content, /Patch/);
  assert.doesNotMatch(content, /Keep proposal|Confirm and apply|Open latest/);
  const last = seasonScoringPreviewView(p, 999, 'Reason kept');
  assert.equal(last.submit.text, 'Apply changes');
  const reason = last.blocks.find((block) => block.type === 'input');
  assert.ok(reason && reason.type === 'input');
  assert.equal(reason.block_id, 'reason');
  assert.equal(reason.element.initial_value, 'Reason kept');
  assert.match(JSON.stringify(last), /Back to edits/);
  assert.equal(JSON.parse(seasonScoringPreviewView(p, -1).private_metadata).page, 0);
  const unknownAo = { ...p, aoLabels: {} };
  assert.match(JSON.stringify(seasonScoringPreviewView(unknownAo, 999)), /Former AO/);
});

test('complete scoped impact requires a reason before its single Apply action', async () => {
  const f = runtime(false, undefined, true);
  const p = scopedPreview();
  const first = seasonScoringPreviewView(p);
  await f.run('yeti_scoring_review', {
    view: { ...f.view, private_metadata: first.private_metadata },
  });
  assert.equal(f.activations.length, 0);
  assert.match(JSON.stringify(f.acknowledgements.at(-1)), /Enter a reason/);
  assert.equal(
    (f.acknowledgements.at(-1) as { response_action: string }).response_action,
    'errors',
  );
  const last = seasonScoringPreviewView(p, 999);
  await f.run('yeti_scoring_review', {
    view: { ...f.view, private_metadata: last.private_metadata },
  });
  assert.equal(f.activations.length, 0);
  assert.match(JSON.stringify(f.acknowledgements.at(-1)), /Enter a reason/);
  await f.run('yeti_scoring_review', {
    view: {
      ...f.view,
      private_metadata: last.private_metadata,
      state: { values: { reason: { value: { value: '  New points  ' } } } },
    },
  });
  assert.deepEqual(f.activations, [
    { requestId: `activate:VONE:${id}`, previewId: id, reason: 'New points', viewId: 'VONE' },
  ]);
  const ack = f.acknowledgements.at(-1) as { response_action: string };
  assert.equal(ack.response_action, 'update');
  assert.match(JSON.stringify(ack), /Applying changes for Winter/);
  assert.match(JSON.stringify(ack), /publication is not complete/);
  assert.equal(f.updates.length, 0, 'submit acknowledgement owns the modal transition');
  assert.equal(f.calls.includes('queue-review'), false);
});

test('Back returns to the same private shared editor and Cancel cannot queue activation', async () => {
  const f = runtime(false, undefined, true);
  const p = seasonScoringPreviewView(scopedPreview());
  await f.run('yeti_scoring_back', {
    body: {
      ...f.body,
      view: { ...f.body.view, callback_id: p.callback_id, private_metadata: p.private_metadata },
      actions: [{ value: id }],
    },
  });
  assert.ok(f.calls.indexOf('cancel') < f.calls.indexOf('return-editor'));
  assert.match(JSON.stringify(f.updates), /Shared editor/);
  assert.equal(f.activations.length, 0);
  const cancelled = runtime(false, undefined, true);
  await cancelled.run('view_closed', {
    view: { ...cancelled.view, private_metadata: p.private_metadata },
  });
  assert.equal(cancelled.calls.includes('cancel'), true);
  assert.equal(cancelled.calls.includes('discard-editor'), true);
  assert.equal(f.calls.includes('discard-editor'), false, 'Back retains edits');
  assert.equal(cancelled.activations.length, 0);
});

test('Back from a failed preview retains edits without treating draft close metadata as a preview', async () => {
  const f = runtime(false, undefined, true);
  await f.run('yeti_scoring_back', {
    body: {
      ...f.body,
      view: {
        ...f.body.view,
        callback_id: 'yeti_setup_submit',
        private_metadata: JSON.stringify({ id, version: 3 }),
      },
      actions: [{ value: id }],
    },
  });
  assert.equal(f.calls.includes('cancel'), false);
  assert.equal(f.calls.includes('discard-editor'), false);
  assert.equal(f.calls.includes('return-editor'), true);
});

test('season progress shows publication honestly, retains exact context and bounds retries', () => {
  const operation = {
    _id: id,
    version: 3,
    seasonId: id,
    seasonLabel: 'Winter',
    seasonStartDate: '2026-12-01',
    seasonEndDate: '2027-02-28',
    status: 'staging',
    retryCount: 0,
    seasons: [{ expectedCount: 8, stagedCount: 3 }],
  };
  const render = (changes: object = {}) =>
    JSON.stringify(seasonScoringProgressView({ ...operation, ...changes } as never));
  assert.match(render(), /3 of 8 entries/);
  assert.match(render(), /updates automatically/);
  assert.match(render(), /Publication is not complete/);
  assert.doesNotMatch(render(), /Success/);
  assert.match(render({ status: 'publishing' }), /Publishing/);
  assert.match(render({ status: 'error' }), /Failed/);
  assert.match(render({ status: 'error' }), /yeti_scoring_retry/);
  assert.doesNotMatch(render({ status: 'error', retryCount: 5 }), /yeti_scoring_retry/);
  assert.match(render({ status: 'completed' }), /Success.*Changes published/);
  assert.match(render({ status: 'completed' }), /yeti_settings_season/);
  assert.doesNotMatch(render({ status: 'completed' }), /yeti_scoring_retry/);
  assert.equal(seasonScoringProgressView(operation as never).private_metadata, id);
});
