import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fenceOpenSeasons } from '../../../src/modules/entry-ledger/season-fence.ts';
import {
  createSeasonRepository,
  provisionSeasonIndexes,
} from '../../../src/modules/entry-ledger/season-repository.ts';
import {
  createSeasonProvider,
  suggestWinterSeason,
} from '../../../src/modules/entry-ledger/seasons.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { openIntegrationDatabase } from '../database-harness.ts';

async function setup() {
  const harness = await openIntegrationDatabase();
  const { db, client } = harness.connection;
  await provisionSeasonIndexes(db);
  await db.collection('installations').insertOne({
    _id: 'TONE',
    teamId: 'TONE',
    appId: 'AAPP1',
    installerUserId: 'UADMIN',
    active: true,
    botToken: {},
  });
  const admin = createWorkspaceContextProvider(db, client, 'AAPP1');
  const context = await admin.resolveWorkspaceContext({
    teamId: 'TONE',
    actorUserId: 'UADMIN',
    appId: 'AAPP1',
  });
  return {
    harness,
    db,
    client,
    admin,
    context,
    provider: createSeasonProvider(db, admin),
    repository: createSeasonRepository(db),
  };
}

test('explicit seasons support leap, same-year and inclusive boundary dates', async () => {
  const state = await setup();
  try {
    const { provider, context } = state;
    const suggestion = suggestWinterSeason(2023, 'America/Chicago');
    assert.throws(() => suggestWinterSeason(99, 'UTC'), /Invalid season year/);
    assert.equal(suggestion.endDate, '2024-02-29');
    const winter = await provider.configureSeason(
      context,
      suggestion,
      undefined,
      'winter',
      'Initial season',
    );
    assert.equal(winter.version, 1);
    assert.equal(
      (await provider.findSeasonByDate(context, '2023-12-01'))?.seasonId,
      winter.seasonId,
    );
    assert.equal(
      (await provider.findSeasonByDate(context, '2024-02-29'))?.seasonId,
      winter.seasonId,
    );
    assert.equal(await provider.findSeasonByDate(context, '2024-03-01'), null);
    assert.equal(await provider.rawSeasonReadiness(context), true);
    const testDay = await provider.configureSeason(
      context,
      {
        selector: 'test-may',
        label: 'Test May',
        startDate: '2024-05-01',
        endDate: '2024-05-01',
        timezone: 'America/Chicago',
      },
      undefined,
      'may',
      'Testing',
    );
    assert.equal(
      (await provider.findSeasonByDate(context, '2024-05-01'))?.seasonId,
      testDay.seasonId,
    );
    assert.equal(
      (await provider.configureSeason(context, suggestion, undefined, 'winter', 'Initial season'))
        .seasonId,
      winter.seasonId,
    );
    await assert.rejects(
      provider.configureSeason(
        context,
        { ...suggestion, selector: 'bad', startDate: '2024-02-29' },
        undefined,
        'overlap',
        'Testing',
      ),
      /SEASON_OVERLAP/,
    );
    assert.throws(() =>
      provider.configureSeason(
        context,
        { ...suggestion, selector: 'invalid', startDate: '2023-02-29' },
        undefined,
        'bad-date',
        'Testing',
      ),
    );
    assert.throws(
      () =>
        provider.configureSeason(
          context,
          { ...suggestion, selector: 'zone', timezone: 'Fake/Zone' },
          undefined,
          'bad-zone',
          'Testing',
        ),
      /IANA timezone/,
    );
    assert.equal(
      await state.db.collection('seasonAudit').countDocuments({ seasonId: winter.seasonId }),
      1,
    );
  } finally {
    await state.harness.close();
  }
});

test('concurrent overlapping creates contend on the catalog fence', async () => {
  const state = await setup();
  try {
    const { provider, context } = state;
    const input = {
      selector: 'one',
      label: 'One',
      startDate: '2025-01-01',
      endDate: '2025-01-31',
      timezone: 'UTC',
    };
    const outcomes = await Promise.allSettled([
      provider.configureSeason(context, input, undefined, 'one', 'Create'),
      provider.configureSeason(
        context,
        { ...input, selector: 'two', startDate: '2025-01-31', endDate: '2025-02-28' },
        undefined,
        'two',
        'Create',
      ),
    ]);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
    assert.equal((await provider.listSeasons(context)).length, 1);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'rejected').length, 1);
  } finally {
    await state.harness.close();
  }
});

test('date edits preserve retained archived references and lock transitions fence writes', async () => {
  const state = await setup();
  try {
    const { provider, context, db, client, repository } = state;
    const season = await provider.configureSeason(
      context,
      {
        selector: 'summer',
        label: 'Summer',
        startDate: '2025-06-01',
        endDate: '2025-06-30',
        timezone: 'UTC',
      },
      undefined,
      'create',
      'Create',
    );
    await db.collection('entries').insertOne({
      teamId: context.teamId,
      regionId: context.regionId,
      seasonId: season.seasonId,
      entryId: 'retained',
      status: 'archived',
      workoutReference: { localDate: '2025-06-01' },
    });
    await db.collection('entries').insertOne({
      teamId: context.teamId,
      regionId: context.regionId,
      seasonId: season.seasonId,
      entryId: 'active',
      status: 'active',
      workoutReference: { localDate: '2025-06-02' },
    });
    await db.collection('entryDrafts').insertOne({
      teamId: context.teamId,
      regionId: context.regionId,
      seasonId: season.seasonId,
      status: 'pending',
    });
    const preview = await provider.getSeasonLockPreview(context, season.seasonId);
    assert.deepEqual(
      { activeEntries: preview.activeEntries, pendingDrafts: preview.pendingDrafts },
      { activeEntries: 1, pendingDrafts: 1 },
    );
    await assert.rejects(
      provider.configureSeason(
        context,
        {
          selector: 'summer',
          label: 'Summer',
          startDate: '2025-06-02',
          endDate: '2025-06-30',
          timezone: 'UTC',
        },
        1,
        'shrink',
        'Adjust',
        season.seasonId,
      ),
      /SEASON_RETAINED_ENTRIES:retained/,
    );
    await assert.rejects(
      provider.setSeasonLock(context, season.seasonId, true, 0, 'stale', 'Lock'),
      /VERSION_CONFLICT/,
    );
    const locked = await provider.setSeasonLock(context, season.seasonId, true, 1, 'lock', 'Close');
    assert.equal(locked.locked, true);
    assert.equal(
      (
        await provider.configureSeason(
          context,
          {
            selector: 'summer',
            label: 'Summer',
            startDate: '2025-06-01',
            endDate: '2025-06-30',
            timezone: 'UTC',
          },
          undefined,
          'create',
          'Create',
        )
      ).version,
      1,
    );
    const session = client.startSession();
    try {
      await assert.rejects(
        session.withTransaction(() =>
          fenceOpenSeasons(repository, context, [season.seasonId], session, async () => {}),
        ),
        /SEASON_LOCKED_OR_MISSING/,
      );
    } finally {
      await session.endSession();
    }
    await assert.rejects(
      provider.configureSeason(
        context,
        {
          selector: 'summer',
          label: 'Summer',
          startDate: '2025-05-01',
          endDate: '2025-06-30',
          timezone: 'UTC',
        },
        2,
        'locked-edit',
        'Adjust',
        season.seasonId,
      ),
      /SEASON_LOCKED/,
    );
    const open = await provider.setSeasonLock(
      context,
      season.seasonId,
      false,
      2,
      'unlock',
      'Reopen',
    );
    assert.equal(open.locked, false);
    assert.equal(open.version, 3);
    assert.equal(
      await db.collection('seasonAudit').countDocuments({ seasonId: season.seasonId }),
      3,
    );
  } finally {
    await state.harness.close();
  }
});

test('cross-season fences use deterministic order and a committed lock blocks later mutations', async () => {
  const state = await setup();
  try {
    const { provider, context, client, repository, db } = state;
    const first = await provider.configureSeason(
      context,
      {
        selector: 'a',
        label: 'A',
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      },
      undefined,
      'a',
      'Create',
    );
    const second = await provider.configureSeason(
      context,
      {
        selector: 'b',
        label: 'B',
        startDate: '2025-02-01',
        endDate: '2025-02-28',
        timezone: 'UTC',
      },
      undefined,
      'b',
      'Create',
    );
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        await fenceOpenSeasons(
          repository,
          context,
          [second.seasonId, first.seasonId, first.seasonId],
          session,
          async () => {},
        );
        await db.collection('entries').insertOne(
          {
            teamId: context.teamId,
            regionId: context.regionId,
            seasonId: second.seasonId,
            entryId: 'moved',
          },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
    assert.equal(
      (await repository.get(context.teamId, context.regionId, first.seasonId))?.mutationFence,
      2,
    );
    assert.equal(
      (await repository.get(context.teamId, context.regionId, second.seasonId))?.mutationFence,
      2,
    );
    await provider.setSeasonLock(context, first.seasonId, true, 1, 'lock-a', 'Close');
    const denied = client.startSession();
    try {
      await assert.rejects(
        denied.withTransaction(() =>
          fenceOpenSeasons(
            repository,
            context,
            [second.seasonId, first.seasonId],
            denied,
            async () => {},
          ),
        ),
        /SEASON_LOCKED_OR_MISSING/,
      );
    } finally {
      await denied.endSession();
    }
    assert.equal(
      (await repository.get(context.teamId, context.regionId, second.seasonId))?.mutationFence,
      2,
    );
  } finally {
    await state.harness.close();
  }
});

test('a concurrent lock and save cannot both commit out of order', async () => {
  const state = await setup();
  try {
    const { provider, context, client, repository, db } = state;
    const season = await provider.configureSeason(
      context,
      {
        selector: 'race',
        label: 'Race',
        startDate: '2025-07-01',
        endDate: '2025-07-31',
        timezone: 'UTC',
      },
      undefined,
      'race-create',
      'Create',
    );
    const save = async () => {
      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          await fenceOpenSeasons(repository, context, [season.seasonId], session, async () => {});
          await db.collection('entries').insertOne(
            {
              teamId: context.teamId,
              regionId: context.regionId,
              seasonId: season.seasonId,
              entryId: 'raced-save',
            },
            { session },
          );
        });
      } finally {
        await session.endSession();
      }
    };
    const outcomes = await Promise.allSettled([
      provider.setSeasonLock(context, season.seasonId, true, 1, 'race-lock', 'Close'),
      save(),
    ]);
    assert.equal(outcomes[0]?.status, 'fulfilled');
    const saved = await db.collection('entries').countDocuments({ entryId: 'raced-save' });
    assert.equal(saved, outcomes[1]?.status === 'fulfilled' ? 1 : 0);
    assert.equal(
      (await repository.get(context.teamId, context.regionId, season.seasonId))?.locked,
      true,
    );
    await assert.rejects(save(), /SEASON_LOCKED_OR_MISSING/);
  } finally {
    await state.harness.close();
  }
});

test('reviewed Home lock binds actor, configuration, entry facts, expiry and current admin', async () => {
  const state = await setup();
  let clock = new Date('2090-01-01T00:00:00Z');
  const provider = createSeasonProvider(state.db, state.admin, () => clock);
  provider.registerConfigurationReader(
    async (c, session) =>
      ((await state.db
        .collection('regionConfigurations')
        .findOne({ teamId: c.teamId, regionId: c.regionId }, { session })) as never) ?? undefined,
  );
  try {
    const { context, db } = state;
    const season = await provider.configureSeason(
      context,
      {
        selector: 'home',
        label: 'Home',
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      },
      undefined,
      'home-create',
      'Create',
    );
    const scope = { teamId: context.teamId, regionId: context.regionId };
    await assert.rejects(
      provider.configureSeason(
        context,
        {
          selector: 'renamed',
          label: 'Home',
          startDate: '2025-01-01',
          endDate: '2025-01-31',
          timezone: 'UTC',
        },
        season.version,
        'rename-selector',
        'Rename selector',
        season.seasonId,
      ),
      /SEASON_IDENTITY_CONFLICT/,
    );
    await db.collection('entryDrafts').insertMany([
      {
        ...scope,
        status: 'editing',
        values: { localDate: '2025-01-01' },
        expiresAt: new Date('2090-02-01'),
      },
      {
        ...scope,
        status: 'queued',
        values: { localDate: '2025-01-31' },
        expiresAt: new Date('2090-02-01'),
      },
      {
        ...scope,
        status: 'editing',
        values: { localDate: '2025-02-01' },
        expiresAt: new Date('2090-02-01'),
      },
      {
        ...scope,
        status: 'editing',
        values: { localDate: '2025-01-01' },
        expiresAt: new Date('2025-12-31'),
      },
      {
        ...scope,
        status: 'saved',
        values: { localDate: '2025-01-01' },
        expiresAt: new Date('2090-02-01'),
      },
    ]);
    const preview = await provider.previewSeasonLock(context, season.seasonId, true);
    assert.equal(preview.pendingDrafts, 2);
    const other = await state.admin.resolveWorkspaceContext({
      teamId: context.teamId,
      actorUserId: 'UOTHER',
      appId: 'AAPP1',
    });
    await db.collection('regions').updateOne(scope, { $push: { adminUserIds: 'UOTHER' } });
    await assert.rejects(
      provider.confirmSeasonLock(other, preview.previewId, 'Forged'),
      /ZodError|Invalid input/,
    );
    await db
      .collection('seasons')
      .updateOne({ ...scope, seasonId: season.seasonId }, { $inc: { mutationFence: 1 } });
    await assert.rejects(
      provider.confirmSeasonLock(context, preview.previewId, 'Stale entry facts'),
      /SEASON_PREVIEW_STALE/,
    );
    const configPreview = await provider.previewSeasonLock(context, season.seasonId, true);
    await db.collection('regionConfigurations').insertOne({ ...scope, revision: 1 });
    await assert.rejects(
      provider.confirmSeasonLock(context, configPreview.previewId, 'Stale config'),
      /SEASON_PREVIEW_STALE/,
    );
    const expired = await provider.previewSeasonLock(context, season.seasonId, true);
    clock = new Date('2090-01-01T00:10:01Z');
    await assert.rejects(
      provider.confirmSeasonLock(context, expired.previewId, 'Expired'),
      /SEASON_PREVIEW_STALE/,
    );
    const revoked = await provider.previewSeasonLock(context, season.seasonId, true);
    await db
      .collection('regions')
      .updateOne(scope, { $pull: { adminUserIds: context.actorUserId } });
    await assert.rejects(
      provider.confirmSeasonLock(context, revoked.previewId, 'Revoked'),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    await db
      .collection('regions')
      .updateOne(scope, { $push: { adminUserIds: context.actorUserId } });
    const cancelled = await provider.previewSeasonLock(context, season.seasonId, true);
    await provider.cancelSeasonLock(context, cancelled.previewId);
    await assert.rejects(
      provider.confirmSeasonLock(context, cancelled.previewId, 'Cancelled'),
      /ZodError|Invalid input/,
    );
    const fresh = await provider.previewSeasonLock(context, season.seasonId, true);
    const locked = await provider.confirmSeasonLock(
      context,
      fresh.previewId,
      'Explicit admin closure',
    );
    assert.equal(locked.locked, true);
    assert.equal(
      (await provider.confirmSeasonLock(context, fresh.previewId, 'Explicit admin closure'))
        .version,
      locked.version,
    );
    assert.equal(
      await db
        .collection('seasonAudit')
        .countDocuments({ ...scope, action: 'lock', reason: 'Explicit admin closure' }),
      1,
    );
    await assert.rejects(
      provider.previewSeasonLock(context, season.seasonId, true),
      /SEASON_ALREADY_LOCKED/,
    );
  } finally {
    await state.harness.close();
  }
});

test('outdated locked-season policy fails closed until a transactional catch-up hook is registered', async () => {
  const state = await setup();
  try {
    const { context, provider, db } = state;
    provider.registerConfigurationReader(
      async (c, session) =>
        ((await db
          .collection('regionConfigurations')
          .findOne({ teamId: c.teamId, regionId: c.regionId }, { session })) as never) ?? undefined,
    );
    const scope = { teamId: context.teamId, regionId: context.regionId };
    const season = await provider.configureSeason(
      context,
      {
        selector: 'outdated',
        label: 'Outdated',
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      },
      undefined,
      'outdated-create',
      'Create',
    );
    const locked = await provider.setSeasonLock(
      context,
      season.seasonId,
      true,
      season.version,
      'outdated-lock',
      'Lock',
    );
    await db.collection('regionConfigurations').insertOne({
      ...scope,
      revision: 1,
      scoringPolicyId: randomUUID(),
      scoringPolicyRevision: 2,
      scoringBands: [{ minF: -40, maxF: 120, points: 3 }],
    });
    await db.collection('entries').insertOne({
      ...scope,
      seasonId: season.seasonId,
      status: 'archived',
      scoringPolicyId: randomUUID(),
      scoringPolicyRevision: 1,
      _id: randomUUID(),
      entryId: randomUUID(),
      schemaVersion: 1,
      temperatureF: 20,
      paxUserIds: ['UPAX'],
      sourceQUserIds: [],
      pointsPerPax: 2,
      generationId: 'legacy',
      version: 1,
      createdBy: 'UADMIN',
      updatedBy: 'UADMIN',
      createdAt: new Date(),
      updatedAt: new Date(),
      workoutReference: {
        aoId: 'test-ao',
        localDate: '2025-01-01',
        localStartTime: '05:30',
        timezone: 'UTC',
        offset: '+00:00',
        startAtUtc: new Date('2025-01-01T05:30:00Z'),
      },
    });
    await assert.rejects(
      provider.setSeasonLock(
        context,
        season.seasonId,
        false,
        locked.version,
        'outdated-unlock',
        'Unlock',
      ),
      /SEASON_POLICY_CATCHUP_REQUIRED/,
    );
    assert.equal((await provider.getSeason(context, 'outdated'))?.locked, true);
    provider.registerUnlockCatchup(async (_context, _season, session) => {
      await db
        .collection('catchupRequests')
        .insertOne({ ...scope, seasonId: season.seasonId }, { session });
      throw new Error('CATCHUP_NOT_PUBLISHED');
    });
    const catchupPreview = await provider.previewSeasonLock(context, season.seasonId, false);
    await assert.rejects(
      provider.confirmSeasonLock(context, catchupPreview.previewId, 'Reviewed explicit unlock'),
      /CATCHUP_NOT_PUBLISHED/,
    );
    assert.equal(await db.collection('catchupRequests').countDocuments(), 0);
    assert.throws(
      () => provider.registerUnlockCatchup(async () => randomUUID()),
      /already registered/,
    );
    assert.equal((await provider.getSeason(context, 'outdated'))?.locked, true);
  } finally {
    await state.harness.close();
  }
});

test('season commands queue atomically and persist a replayable committed outcome', async () => {
  const state = await setup();
  try {
    const { provider, context, db } = state;
    const season = await provider.configureSeason(
      context,
      {
        selector: 'queued',
        label: 'Queued',
        startDate: '2025-01-01',
        endDate: '2025-01-31',
        timezone: 'UTC',
      },
      undefined,
      'queued-create',
      'Create',
    );
    const preview = await provider.previewSeasonLock(context, season.seasonId, true);
    await assert.rejects(
      provider.queueSeasonLock(context, preview.previewId, 'Close', async (_c, _job, session) => {
        await db.collection('testSeasonQueue').insertOne({ key: 'rollback' }, { session });
        throw new Error('QUEUE_UNAVAILABLE');
      }),
      /QUEUE_UNAVAILABLE/,
    );
    assert.equal(await db.collection('seasonLockRequests').countDocuments(), 0);
    assert.equal(await db.collection('testSeasonQueue').countDocuments(), 0);
    const enqueue = async (_c: unknown, job: unknown, session: import('mongodb').ClientSession) => {
      await db.collection('testSeasonQueue').insertOne({ job }, { session });
    };
    const request = await provider.queueSeasonLock(context, preview.previewId, 'Close', enqueue);
    assert.equal(request.status, 'queued');
    await provider.queueSeasonLock(context, preview.previewId, 'Close', enqueue);
    assert.equal(await db.collection('testSeasonQueue').countDocuments(), 1);
    await assert.rejects(
      provider.queueSeasonLock(context, preview.previewId, 'Different reason', enqueue),
      /OPERATION_KEY_CONFLICT/,
    );
    await provider.commitSeasonLockRequest(context, request._id);
    const saved = await provider.seasonLockRequest({
      teamId: context.teamId,
      regionId: context.regionId,
      payloadRef: request._id,
    });
    assert.equal(saved.status, 'saved');
    assert.equal(saved.result?.locked, true);
    await provider.commitSeasonLockRequest(context, request._id);
    assert.equal(await db.collection('seasonAudit').countDocuments({ action: 'lock' }), 1);
    assert.equal((await provider.latestSeasonLockRequest(context))?.status, 'saved');
    const unlock = await provider.previewSeasonLock(context, season.seasonId, false);
    await provider.queueSeasonLock(context, unlock.previewId, 'Unlock later', enqueue);
    await db
      .collection('regions')
      .updateOne(
        { teamId: context.teamId, regionId: context.regionId },
        { $set: { adminUserIds: ['UOTHER'] } },
      );
    const rejected = await provider.commitSeasonLockRequest(context, unlock.previewId);
    assert.equal(rejected.status, 'failed');
    assert.match(rejected.outcome, /NOT_FOUND_OR_FORBIDDEN/);
    assert.equal((await provider.getSeason(context, 'queued'))?.locked, true);
  } finally {
    await state.harness.close();
  }
});

test('failed durable summary refresh insertion rolls back the season lock and lifecycle audit', async () => {
  const s = await setup();
  try {
    const season = await s.provider.configureSeason(
      s.context,
      suggestWinterSeason(2026, 'UTC'),
      undefined,
      'refresh-season',
      'Setup',
    );
    await s.db.createCollection('scoreSummaryRefreshes', {
      validator: { $jsonSchema: { required: ['rejectTestManifest'] } },
    });
    await assert.rejects(
      s.provider.setSeasonLock(
        s.context,
        season.seasonId,
        true,
        season.version,
        'rollback-lock',
        'Close',
      ),
      /validation/,
    );
    assert.deepEqual(
      await s.repository.get(s.context.teamId, s.context.regionId, season.seasonId),
      season,
    );
    assert.equal(await s.db.collection('seasonAudit').countDocuments({ action: 'lock' }), 0);
    assert.equal(await s.db.collection('scoreSummaryRefreshes').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});
