import assert from 'node:assert/strict';
import test from 'node:test';
import {
  seasonLockView,
  seasonTransitionNotice,
} from '../../../src/modules/entry-ledger/season-home.ts';

test('lock preview warns about pending drafts without removing confirmation', () => {
  const view = seasonLockView({
    previewId: '00000000-0000-4000-8000-000000000001',
    locked: true,
    season: {
      selector: 'test',
      label: '<Test>',
      startDate: '2024-02-29',
      endDate: '2024-02-29',
      timezone: 'UTC',
      locked: false,
    },
    activeEntries: 2,
    archivedEntries: 1,
    pendingDrafts: 3,
  });
  assert.equal(view.submit.text, 'Confirm lock');
  assert.match(JSON.stringify(view), /3 pending drafts/);
  assert.match(JSON.stringify(view), /2024-02-29/);
  assert.match(JSON.stringify(view), /&lt;Test&gt;/);
});

test('season transition errors give actionable refresh and catch-up guidance', () => {
  assert.match(seasonTransitionNotice(new Error('SEASON_PREVIEW_STALE')), /fresh preview/);
  assert.match(seasonTransitionNotice(new Error('SEASON_POLICY_CATCHUP_REQUIRED')), /scoring/);
  assert.match(seasonTransitionNotice(new Error('NOT_FOUND_OR_FORBIDDEN')), /admin/);
  assert.match(seasonTransitionNotice(new Error('A reason is required.')), /reason/);
  assert.match(seasonTransitionNotice(undefined), /not changed/);
});

test('registered season handlers preserve private preview, validation, confirmation and cancellation paths', async () => {
  const { createWorkspaceContextProvider } = await import(
    '../../../src/modules/workspace-foundation/context.ts'
  );
  const { registerSeasonHomeRuntime, seasonAdminHomeBlocks } = await import(
    '../../../src/modules/entry-ledger/season-home.ts'
  );
  const regionId = '00000000-0000-4000-8000-000000000001';
  const seasonId = '00000000-0000-4000-8000-000000000002';
  const contexts = createWorkspaceContextProvider(
    {
      collection: (name: string) => ({
        findOne: async () =>
          name === 'installations'
            ? {
                _id: 'TONE',
                teamId: 'TONE',
                operations: { enqueue: async () => ({}) as never },
                publishOutcome: async (_context, notice) => {
                  outcomes.push(notice);
                },
                appId: 'AAPP1',
                installerUserId: 'UADMIN',
                active: true,
                botToken: {},
              }
            : { _id: 'TONE', teamId: 'TONE', regionId, adminUserIds: ['UADMIN'] },
        updateOne: async () => ({ matchedCount: 1 }),
      }),
    } as never,
    {} as never,
    'AAPP1',
  );
  const season = {
    seasonId,
    selector: 'one',
    label: 'One',
    startDate: '2024-02-29',
    endDate: '2024-02-29',
    timezone: 'UTC',
    locked: false,
  };
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<void>>();
  const updates: unknown[] = [],
    acknowledgements: unknown[] = [];
  let available = true,
    fail = false,
    cancelled = false,
    confirmed = false;
  const client = {
    users: {
      info: async () => ({ ok: true, user: { id: 'UADMIN', team_id: 'TONE', deleted: false } }),
    },
    views: {
      open: async () => ({ view: available ? { id: 'VONE' } : undefined }),
      update: async (args: unknown) => {
        updates.push(args);
      },
    },
  };
  const outcomes: string[] = [];
  const worker = registerSeasonHomeRuntime({
    app: {
      options: (id: string, fn: (args: Record<string, unknown>) => Promise<void>) => {
        handlers.set(`options:${id}`, fn);
      },
      action: (id: string | RegExp, fn: (args: Record<string, unknown>) => Promise<void>) => {
        handlers.set(
          typeof id === 'string'
            ? id
            : id.source.includes('edit_lock')
              ? 'yeti_season_preview'
              : 'yeti_season_page',
          fn,
        );
      },
      view: (
        id: string | { type: string },
        fn: (args: Record<string, unknown>) => Promise<void>,
      ) => {
        handlers.set(typeof id === 'string' ? id : id.type, fn);
      },
      logger: { info() {} },
    } as never,
    operations: { enqueue: async () => ({}) as never },
    publishOutcome: async (_context, notice) => {
      outcomes.push(notice);
    },
    appId: 'AAPP1',
    contexts,
    seasons: {
      listSeasons: async () => [season],
      previewSeasonLock: async () => {
        if (fail) throw new Error('VERSION_CONFLICT');
        return {
          season,
          previewId: seasonId,
          locked: true,
          activeEntries: 2,
          archivedEntries: 0,
          pendingDrafts: 1,
        };
      },
      inspectSeasonLockPreview: async (_context: unknown, previewId: string) => {
        assert.equal(previewId, seasonId);
        if (fail) throw new Error('SEASON_PREVIEW_STALE');
        return {
          season,
          previewId,
          locked: false,
          catchupRequired: true,
          activeEntries: 2,
          archivedEntries: 0,
          pendingDrafts: 1,
        };
      },
      queueSeasonLock: async () => {
        if (fail) throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
        return { status: 'queued' };
      },
      seasonLockRequest: async () => ({ _id: seasonId, actorUserId: 'UADMIN' }),
      commitSeasonLockRequest: async () => {
        if (fail) throw new Error('SEASON_POLICY_CATCHUP_REQUIRED');
        confirmed = true;
        return { status: 'saved', outcome: 'Season One is now locked.' };
      },
      cancelSeasonLock: async () => {
        if (fail) throw new Error('STALE');
        cancelled = true;
      },
    } as never,
  });
  const args = {
    ack: async (value: unknown) => {
      acknowledgements.push(value);
    },
    client,
    body: {
      team: { id: 'TONE' },
      user: { id: 'UADMIN' },
      trigger_id: 'TRIGGER',
      actions: [{ value: seasonId }],
    },
    view: {
      id: 'VONE',
      private_metadata: seasonId,
      state: { values: { reason: { value: { value: 'Close season' } } } },
    },
  };
  const search = handlers.get('options:yeti_season_preview');
  assert.ok(search);
  await search({ ...args, options: { value: 'one' } });
  assert.match(JSON.stringify(acknowledgements.at(-1)), /2024-02-29/);
  await search({ ...args, options: { value: 'unmatched' } });
  assert.deepEqual(acknowledgements.at(-1), { options: [] });
  await search({
    ...args,
    body: { team: { id: 'TONE' }, user: { id: 'UOTHER' } },
    options: { value: '' },
  });
  assert.deepEqual(acknowledgements.at(-1), { options: [] });
  const preview = handlers.get('yeti_season_preview');
  assert.ok(preview);
  await preview(args);
  assert.match(JSON.stringify(updates.at(-1)), /Confirm lock/);
  const page = handlers.get('yeti_season_page');
  assert.ok(page);
  const pageArgs = {
    ...args,
    body: {
      ...args.body,
      view: { id: 'VONE', hash: 'hash' },
      actions: [{ value: JSON.stringify({ previewId: seasonId, page: 1 }) }],
    },
  };
  await page(pageArgs);
  assert.match(JSON.stringify(updates.at(-1)), /Unlock and catch up/);
  assert.match(JSON.stringify(updates.at(-1)), /hash/);
  fail = true;
  await page(pageArgs);
  assert.match(JSON.stringify(updates.at(-1)), /fresh preview/);
  await preview(args);
  assert.match(JSON.stringify(updates.at(-1)), /fresh preview/);
  const before = updates.length;
  available = false;
  await preview(args);
  await preview({ ...args, body: {} });
  assert.equal(updates.length, before);
  const save = handlers.get('yeti_season_confirm');
  assert.ok(save);
  await save({ ...args, view: { ...args.view, state: { values: {} } } });
  assert.match(JSON.stringify(acknowledgements.at(-1)), /Enter a reason/);
  await save(args);
  assert.match(JSON.stringify(acknowledgements.at(-1)), /scoring/);
  fail = false;
  await save(args);
  assert.deepEqual(acknowledgements.at(-1), { response_action: 'clear' });
  assert.equal(confirmed, false);
  const result = await worker({ teamId: 'TONE', regionId, payloadRef: seasonId } as never);
  assert.equal(result.status, 'succeeded');
  assert.equal(confirmed, true);
  assert.match(outcomes.at(-1) ?? '', /now locked/);
  const retry = await worker({
    teamId: 'TONE',
    regionId: 'wrong-region',
    payloadRef: seasonId,
  } as never);
  assert.equal(retry.status, 'pending');
  const close = handlers.get('view_closed');
  assert.ok(close);
  await close(args);
  assert.equal(cancelled, true);
  fail = true;
  await close(args);
  assert.match(
    JSON.stringify(seasonAdminHomeBlocks([season as never, { ...season, locked: true } as never])),
    /yeti_settings_season/,
  );
});

test('outdated unlock previews every catch-up row and preserves the reason input identity across pages', () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const metric = { userId: 'UPAX', points: 39, days: 1, rank: 1, patch: false };
  const preview = {
    previewId: id,
    locked: false,
    catchupRequired: true,
    season: {
      selector: 'old',
      label: 'Old',
      startDate: '2025-01-01',
      endDate: '2025-12-31',
      timezone: 'UTC',
      locked: true,
    },
    activeEntries: 20,
    archivedEntries: 1,
    pendingDrafts: 2,
    catchupImpact: {
      retainedEntries: 21,
      activeEntries: 20,
      oldTotal: 39,
      newTotal: 40,
      pax: Array.from({ length: 25 }, (_, index) => ({
        userId: `UPAX${index}`,
        before: metric,
        after: { ...metric, points: 40, patch: true },
      })),
      aos: [{ aoId: 'ao', oldPoints: 39, newPoints: 40, oldRank: 1, newRank: 1 }],
      entries: [{ entryId: id, status: 'archived' as const, oldPoints: 39, newPoints: 40 }],
    },
  };
  const first = seasonLockView(preview);
  assert.equal(first.submit.text, 'Unlock and catch up');
  assert.match(JSON.stringify(first), /relocking stay fenced/);
  const all = [0, 1, 2].map((page) => seasonLockView(preview, page));
  const text = JSON.stringify(all);
  assert.match(text, /UPAX24/);
  assert.match(text, /patch pending → earned/);
  assert.match(text, /archived/);
  for (const view of all) {
    assert.ok(view.blocks.length < 100);
    assert.equal(view.private_metadata, id);
    assert.ok(view.blocks.some((block) => block.type === 'input' && block.block_id === 'reason'));
  }
});

test('Home lists every season in one ordered list without paging controls', async () => {
  const { seasonAdminHomeBlocks } = await import(
    '../../../src/modules/entry-ledger/season-home.ts'
  );
  const seasons = Array.from({ length: 80 }, (_, i) => ({
    seasonId: crypto.randomUUID(),
    label: `Unified season ${i}`,
    startDate: `${2020 + i}-01-01`,
    endDate: `${2020 + i}-12-31`,
    locked: false,
  }));
  const blocks = seasonAdminHomeBlocks(seasons as never, 1);
  assert.equal(blocks.filter((b) => 'accessory' in b).length, 80);
  assert.doesNotMatch(JSON.stringify(blocks), /Next seasons|Previous seasons|Seasons page/);
});
