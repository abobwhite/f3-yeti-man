import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parsePolicyLines,
  registerScoringHomeRuntime,
  scoringAdminHomeBlocks,
  scoringOperationView,
  scoringPreviewView,
  scoringProposalForm,
  scoringProposalNotice,
  scoringProposalView,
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
  assert.match(JSON.stringify(scoringAdminHomeBlocks()), /yeti_scoring_open/);
});

test('policy line parser preserves arbitrary whole values and rejects malformed lines', () => {
  assert.deepEqual(parsePolicyLines(' -40, 0, 0\n1, +120, 7 '), [
    { minF: -40, maxF: 0, points: 0 },
    { minF: 1, maxF: 120, points: 7 },
  ]);
  for (const input of ['', 'a, 1, 2', '1.5, 2, 4', '1,2', '1,2,3,4', '1,2,3\n\n4,5,6'])
    assert.throws(() => parsePolicyLines(input), /whole numbers/);
});

test('impact pagination exposes every participant, AO rank, archived entry and locked exclusion', () => {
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
  assert.match(JSON.stringify(scoringPreviewView(p, -1)), /Impact page 1/);
});

type Handler = (args: Record<string, unknown>) => Promise<void>;
function runtime(reviewed = false, operation?: Parameters<typeof scoringOperationView>[0]) {
  const handlers = new Map<string, Handler>();
  const calls: string[] = [],
    updates: unknown[] = [],
    acknowledgements: unknown[] = [];
  let denied = false,
    stale = false,
    configured = true;
  let proposalFailure: Error | undefined;
  const c = { teamId: 'TONE', regionId: id, actorUserId: 'UADMIN', installationId: 'TONE' };
  const client = {
    views: {
      open: async () => {
        calls.push('open');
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
      action: (key: string | RegExp, fn: Handler) =>
        handlers.set(
          typeof key === 'string'
            ? key
            : key.test('yeti_scoring_page')
              ? 'yeti_scoring_page'
              : 'yeti_scoring_refresh',
          fn,
        ),
      view: (key: string | { type: string }, fn: Handler) =>
        handlers.set(typeof key === 'string' ? key : key.type, fn),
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
        return configured ? { revision: 1, scoringBands: bands } : undefined;
      },
    } as never,
    activation: {
      queueActivation: async (_c, input) => {
        calls.push('queue-activation');
        assert.equal(input.previewId, id);
        assert.equal(input.reason, 'New points');
      },
      queueResume: async (_c, input) => {
        calls.push('queue-resume');
        assert.equal(input.operationId, id);
        assert.equal(input.requestId, `resume:VONE:${id}:3:${id}`);
      },
      latestOperation: async () => {
        calls.push('operation');
        return operation;
      },
    },
    jobs: {
      queueProposal: async (
        _c: unknown,
        input: { revision: number; bands: unknown; requestId: string },
      ) => {
        calls.push('queue-proposal');
        if (stale || denied) throw new Error('CONFIGURATION_REVISION_CONFLICT');
        assert.equal(input.revision, 1);
        assert.deepEqual(input.bands, bands);
        assert.equal(input.requestId, 'propose:VONE');
      },
      queueReview: async (_c: unknown, input: { previewId: string; requestId: string }) => {
        calls.push('queue-review');
        if (stale || denied) throw new Error('SCORING_PREVIEW_STALE');
        assert.equal(input.previewId, id);
        assert.equal(input.requestId, 'review:VONE');
      },
    } as never,
    scoring: {
      latest: async () => {
        calls.push('latest');
        if (stale) return undefined;
        return preview();
      },
      propose: async (_c: unknown, value: unknown, revision: number) => {
        calls.push('propose');
        if (proposalFailure) throw proposalFailure;
        assert.deepEqual(value, bands);
        assert.equal(revision, 1);
        if (stale || denied) throw new Error('SCORING_PREVIEW_STALE');
        return preview();
      },
      inspect: async (_c: unknown, value: string) => {
        calls.push('inspect');
        assert.equal(value, id);
        if (stale) throw new Error('SCORING_PREVIEW_STALE');
        return { ...preview(), status: reviewed ? 'reviewed' : 'proposed' };
      },
      review: async (_c: unknown, value: string) => {
        calls.push('review');
        assert.equal(value, id);
        if (stale) throw new Error('SCORING_PREVIEW_STALE');
        return preview();
      },
      cancel: async (_c: unknown, value: string) => {
        calls.push('cancel');
        assert.equal(value, id);
        if (stale) throw new Error('SCORING_PREVIEW_STALE');
      },
    } as never,
  });
  const body = {
    team: { id: 'TONE' },
    user: { id: 'UADMIN' },
    trigger_id: 'TRIGGER',
    actions: [{ value: JSON.stringify({ id, page: 1 }) }],
    view: { id: 'VONE', hash: 'hash' },
  };
  const view = {
    id: 'VONE',
    private_metadata: JSON.stringify({ revision: 1 }),
    state: { values: { bands0: { value: { value: '-40, 120, 4' } } } },
  };
  async function run(key: string, extra: Record<string, unknown> = {}) {
    const handler = handlers.get(key);
    assert.ok(handler, key);
    await handler({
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
    acknowledgements,
    body,
    view,
    run,
    deny: () => {
      denied = true;
    },
    stale: () => {
      stale = true;
    },
    failProposal: (error: Error) => {
      proposalFailure = error;
    },
    unconfigure: () => {
      configured = false;
    },
  };
}

test('scoring opening consumes its trigger before database work and denies unauthorized/unconfigured actors', async () => {
  const f = runtime();
  await f.run('yeti_scoring_open');
  assert.ok(f.calls.indexOf('ack') < f.calls.indexOf('resolve'));
  assert.ok(f.calls.indexOf('open') < f.calls.indexOf('resolve'));
  assert.match(JSON.stringify(f.updates), /Temperature bands/);
  for (const alter of ['deny', 'unconfigure'] as const) {
    const g = runtime();
    g[alter]();
    await g.run('yeti_scoring_open');
    assert.equal(JSON.stringify(g.updates).includes('Temperature bands'), false);
  }
  const g = runtime();
  await g.run('yeti_scoring_open', { body: {} });
  assert.deepEqual(g.calls, ['ack']);
});

test('propose durably queues before clearing and never races a remote modal update with its response', async () => {
  const f = runtime();
  await f.run('yeti_scoring_propose');
  assert.deepEqual(f.calls, ['resolve', 'queue-proposal', 'ack']);
  assert.deepEqual(f.acknowledgements.at(-1), { response_action: 'clear' });
  assert.equal(f.updates.length, 0);
  const g = runtime();
  g.stale();
  await g.run('yeti_scoring_propose');
  assert.match(JSON.stringify(g.acknowledgements), /changed|reopen/i);
  const h = runtime();
  await h.run('yeti_scoring_propose', { view: { ...h.view, private_metadata: 'bad' } });
  assert.equal(h.calls.includes('queue-proposal'), false);
  assert.match(JSON.stringify(h.acknowledgements), /Could not preview/);
  const k = runtime();
  await k.run('yeti_scoring_propose', {
    view: { ...k.view, state: { values: { bands0: { value: { value: 'not a policy' } } } } },
  });
  assert.deepEqual(k.calls, ['ack']);
  assert.match(JSON.stringify(k.acknowledgements), /Could not preview/);
});

test('pagination inspects current previews, binds view updates and replaces stale views privately', async () => {
  const f = runtime();
  await f.run('yeti_scoring_page');
  assert.ok(f.calls.indexOf('ack') < f.calls.indexOf('inspect'));
  assert.match(JSON.stringify(f.updates), /Impact page 2/);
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

test('review queues before clear, latest preview opens via a fresh trigger, and cancel remains safe', async () => {
  const f = runtime();
  await f.run('yeti_scoring_review', { view: { ...f.view, private_metadata: id } });
  assert.deepEqual(f.calls, ['resolve', 'inspect', 'queue-review', 'ack']);
  assert.deepEqual(f.acknowledgements.at(-1), { response_action: 'clear' });
  assert.equal(f.updates.length, 0);
  const g = runtime();
  g.stale();
  await g.run('yeti_scoring_review', { view: { ...g.view, private_metadata: id } });
  assert.match(JSON.stringify(g.acknowledgements), /Could not queue/);
  const h = runtime();
  await h.run('view_closed', { view: { ...h.view, private_metadata: id } });
  assert.deepEqual(h.calls, ['ack', 'resolve', 'cancel']);
  const k = runtime();
  k.stale();
  await k.run('view_closed', { view: { ...k.view, private_metadata: id } });
  assert.deepEqual(k.calls, ['ack', 'resolve', 'cancel', 'info']);
  const latest = runtime();
  await latest.run('yeti_scoring_latest');
  assert.ok(latest.calls.indexOf('open') < latest.calls.indexOf('resolve'));
  assert.match(JSON.stringify(latest.updates), /PROPOSED ONLY/);
  const unavailable = runtime();
  unavailable.stale();
  await unavailable.run('yeti_scoring_latest');
  assert.match(JSON.stringify(unavailable.updates), /No current scoring preview/);
});

test('failed policy validation preserves raw table chunks and explains exact gaps for correction', async () => {
  const f = runtime();
  const chunks = [' -40, 0, 5 ', ' 2, 120, 0 ', ''];
  f.failProposal(new RangeError('Scoring bands leave a gap from 1°F to 1°F.'));
  await f.run('yeti_scoring_propose', {
    view: {
      ...f.view,
      state: {
        values: Object.fromEntries(chunks.map((value, i) => [`bands${i}`, { value: { value } }])),
      },
    },
  });
  const update = f.acknowledgements.at(-1) as { view: ReturnType<typeof scoringProposalForm> };
  assert.equal(update.view.callback_id, 'yeti_scoring_propose');
  assert.deepEqual(JSON.parse(update.view.private_metadata), { revision: 1 });
  const inputs = update.view.blocks.filter((b) => b.type === 'input');
  assert.deepEqual(
    inputs.map((b) => b.element.initial_value ?? ''),
    chunks,
  );
  assert.equal(update.view.submit.text, 'Preview');
  assert.match(JSON.stringify(update), /Scoring bands leave a gap from 1°F to 1°F/);
  assert.match(JSON.stringify(update), /"type":"alert"/);
  assert.deepEqual(f.calls, ['ack']);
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

test('operation view distinguishes desired and applied policies, pages every season and limits retries', () => {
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

test('progress callbacks use fresh triggers, current authorization, protected refreshes and the same resumable operation', async () => {
  const operation = {
    _id: id,
    version: 3,
    status: 'error',
    publishedPolicyRevision: 1,
    desiredPolicy: { revision: 2 },
    retryCount: 0,
    seasons: [],
  } as never;
  const f = runtime(false, operation);
  await f.run('yeti_scoring_status');
  assert.ok(f.calls.indexOf('open') < f.calls.indexOf('resolve'));
  assert.ok(f.calls.indexOf('authorize') < f.calls.indexOf('operation'));
  assert.match(JSON.stringify(f.updates.at(-1)), /Desired policy/);
  await f.run('yeti_scoring_refresh', {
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
  assert.ok(f.calls.includes('queue-resume'));
  assert.match(JSON.stringify(f.updates.at(-1)), /hash/);
  await f.run('yeti_scoring_refresh', {
    body: {
      ...f.body,
      actions: [{ action_id: 'yeti_scoring_refresh', value: JSON.stringify({ page: 0 }) }],
    },
  });
  assert.match(JSON.stringify(f.updates.at(-1)), /Scoring update/);
  await f.run('yeti_scoring_refresh', { body: { ...f.body, actions: [{ value: 'bad' }] } });
  assert.match(JSON.stringify(f.updates.at(-1)), /committed progress is retained/);
  const denied = runtime(false, operation);
  denied.deny();
  await denied.run('yeti_scoring_refresh', {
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
  assert.equal(denied.calls.includes('operation'), false);
  const empty = runtime();
  await empty.run('yeti_scoring_status');
  assert.match(JSON.stringify(empty.updates.at(-1)), /No scoring update/);
  empty.deny();
  await empty.run('yeti_scoring_status');
  assert.match(JSON.stringify(empty.updates.at(-1)), /Check current admin access/);
});
