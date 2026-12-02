import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createScoringPreviewProvider } from '../../../src/modules/entry-ledger/scoring-preview.ts';
import { provisionScoringPreviewIndexes } from '../../../src/modules/entry-ledger/scoring-preview-repository.ts';
import { provisionSeasonIndexes } from '../../../src/modules/entry-ledger/season-repository.ts';
import { createSeasonProvider } from '../../../src/modules/entry-ledger/seasons.ts';
import {
  createConfigurationProvider,
  provisionConfigurationIndexes,
} from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { provisionScoringProposalIndexes } from '../../../src/modules/workspace-foundation/scoring-policies.ts';
import { fixtureDirectory } from '../../fixtures/f3-directory.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';
import { openIntegrationDatabase } from '../database-harness.ts';

async function setup() {
  const harness = await openIntegrationDatabase(),
    { db, client } = harness.connection;
  await provisionConfigurationIndexes(db);
  await provisionSeasonIndexes(db);
  await provisionScoringProposalIndexes(db);
  await provisionScoringPreviewIndexes(db);
  await db.collection('installations').insertOne({
    _id: 'TONE',
    teamId: 'TONE',
    appId: 'AAPP',
    installerUserId: 'UADMIN',
    active: true,
    botToken: {},
  });
  const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
  const context = await contexts.resolveWorkspaceContext({
    teamId: 'TONE',
    actorUserId: 'UADMIN',
    appId: 'AAPP',
  });
  const directory = fixtureDirectory({
    ...manualFixture().config,
    regionName: 'One',
    aos: [
      {
        ...manualFixture().config.aos[0],
        name: 'One',
        channelId: 'CONE',
        schedule: { mon: ['05:30'] },
      },
    ],
  });
  const configuration = createConfigurationProvider(db, contexts, () => new Date(), directory);
  const seasons = createSeasonProvider(db, contexts);
  const season = await seasons.configureSeason(
    context,
    {
      selector: 'test',
      label: 'Test',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      timezone: 'UTC',
    },
    undefined,
    'create',
    'Test',
  );
  const aoId = randomUUID(),
    policyId = randomUUID();
  await db.collection('regionConfigurations').insertOne({
    ...configuration.getSuggestedSetup(),
    _id: 'TONE',
    teamId: 'TONE',
    regionId: context.regionId,
    regionName: 'One',
    f3NationRegionId: 10,
    timezone: 'UTC',
    revision: 1,
    scoringPolicyId: policyId,
    scoringPolicyRevision: 1,
    confirmedBy: 'UADMIN',
    confirmedAt: new Date(),
    fence: 0,
    automaticBackblastRepliesEnabled: false,
    aos: [
      {
        aoId,
        f3NationAoId: 20,
        name: 'One',
        channelId: 'CONE',
        schedule: { mon: ['05:30'] },
        active: true,
      },
    ],
  });
  const entry = (status: 'active' | 'archived', user: string) => {
    const id = randomUUID();
    return {
      _id: id,
      entryId: id,
      schemaVersion: 1,
      teamId: 'TONE',
      regionId: context.regionId,
      seasonId: season.seasonId,
      workoutReference: {
        aoId,
        localDate: '2026-11-01',
        localStartTime: '05:30',
        timezone: 'UTC',
        offset: '+00:00',
        startAtUtc: new Date('2026-11-01T05:30:00Z'),
      },
      temperatureF: 0,
      paxUserIds: [user],
      sourceQUserIds: [],
      pointsPerPax: 5,
      scoringPolicyId: policyId,
      scoringPolicyRevision: 1,
      generationId: 'initial',
      status,
      version: 1,
      createdBy: 'UADMIN',
      updatedBy: 'UADMIN',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
  };
  await db.collection('entries').insertMany([entry('active', 'UA'), entry('archived', 'UB')]);
  let timestamp = new Date();
  const provider = createScoringPreviewProvider({
    db,
    contexts,
    configuration,
    now: () => timestamp,
  });
  return {
    harness,
    db,
    client,
    contexts,
    context,
    configuration,
    seasons,
    season,
    provider,
    entry,
    expire: () => {
      timestamp = new Date(timestamp.getTime() + 16 * 60_000);
    },
  };
}
const bands = [{ minF: -40, maxF: 120, points: 40 }];
test('immutable proposals snapshot open/archived impact, exclude locked, review and cancel never activate', async () => {
  const s = await setup();
  try {
    const locked = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'locked',
        label: 'Locked',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        timezone: 'UTC',
      },
      undefined,
      'other',
      'Test',
    );
    await s.seasons.setSeasonLock(s.context, locked.seasonId, true, 1, 'lock', 'Test');
    const lockedEntry = s.entry('active', 'ULOCKED');
    await s.db.collection('entries').insertOne({
      ...lockedEntry,
      seasonId: locked.seasonId,
      workoutReference: { ...lockedEntry.workoutReference, localDate: '2026-10-01' },
    });
    const old = await s.configuration.rawConfiguration(s.context);
    const preview = await s.provider.propose(s.context, bands, 1);
    assert.equal(preview.seasons[0]?.impact.retainedEntries, 2);
    assert.equal(preview.seasons[0]?.impact.activeEntries, 1);
    assert.equal(preview.seasons[0]?.impact.pax.length, 1);
    assert.equal(preview.excludedLockedSeasons[0]?.seasonId, locked.seasonId);
    assert.equal(preview.excludedLockedSeasons[0]?.retainedEntries, 1);
    assert.equal((await s.provider.review(s.context, preview._id)).status, 'reviewed');
    assert.deepEqual(await s.configuration.rawConfiguration(s.context), old);
    assert.equal(
      (await s.db.collection('entries').findOne({ status: 'archived' }))?.pointsPerPax,
      5,
    );
    const next = await s.provider.propose(
      s.context,
      [
        { minF: -40, maxF: 0, points: 0 },
        { minF: 1, maxF: 120, points: 3 },
      ],
      1,
    );
    await s.provider.cancel(s.context, next._id);
    await s.provider.cancel(s.context, next._id);
    await assert.rejects(s.provider.review(s.context, next._id), /CANCELLED/);
    assert.deepEqual(
      (await s.db.collection('scoringPolicyProposals').findOne({ _id: preview.policy._id }))?.bands,
      bands,
    );
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments(), 2);
    assert.equal(await s.db.collection('entryRevisions').countDocuments(), 0);
  } finally {
    await s.harness.close();
  }
});
test('fact/config/season changes, expiry, actor identity and revoked admins reject stale previews', async () => {
  const s = await setup();
  try {
    let preview = await s.provider.propose(s.context, bands, 1);
    await s.db.collection('entries').updateOne({ status: 'active' }, { $inc: { version: 1 } });
    await assert.rejects(s.provider.review(s.context, preview._id), /STALE/);
    preview = await s.provider.propose(s.context, bands, 1);
    await s.db
      .collection('regionConfigurations')
      .updateOne({ _id: 'TONE' }, { $inc: { revision: 1 } });
    await assert.rejects(s.provider.review(s.context, preview._id), /STALE/);
    await assert.rejects(s.provider.propose(s.context, bands, 1), /REVISION_CONFLICT/);
    preview = await s.provider.propose(s.context, bands, 2);
    await s.seasons.setSeasonLock(s.context, s.season.seasonId, true, 1, 'lock', 'Test');
    await assert.rejects(s.provider.review(s.context, preview._id), /STALE/);
    preview = await s.provider.propose(s.context, bands, 2);
    s.expire();
    await assert.rejects(s.provider.review(s.context, preview._id), /EXPIRED/);
    const other = await s.contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    await s.db
      .collection('regions')
      .updateOne({ _id: 'TONE' }, { $set: { adminUserIds: ['UADMIN', 'UOTHER'] } });
    await assert.rejects(s.provider.review(other, preview._id), /NOT_FOUND/);
    await s.db
      .collection('regions')
      .updateOne({ _id: 'TONE' }, { $set: { adminUserIds: ['UOTHER'] } });
    await assert.rejects(s.provider.cancel(s.context, preview._id), /FORBIDDEN/);
  } finally {
    await s.harness.close();
  }
});
test('invalid/unsafe proposals roll back without saving policy documents', async () => {
  const s = await setup();
  try {
    for (const invalid of [
      [{ minF: -40, maxF: 119, points: 1 }],
      [{ minF: -40, maxF: 120, points: -1 }],
      [{ minF: -40, maxF: 120, points: 0.5 }],
      [
        { minF: -40, maxF: 0, points: 1 },
        { minF: 0, maxF: 120, points: 2 },
      ],
    ])
      await assert.rejects(s.provider.propose(s.context, invalid, 1));
    await s.db.collection('entries').insertOne(s.entry('active', 'UA'));
    await assert.rejects(
      s.provider.propose(s.context, [{ minF: -40, maxF: 120, points: Number.MAX_SAFE_INTEGER }], 1),
      /safe integer/,
    );
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments(), 0);
  } finally {
    await s.harness.close();
  }
});

test('cross-tenant lookup cannot inspect another proposal and oversized open history fails closed', async () => {
  const s = await setup();
  try {
    const preview = await s.provider.propose(s.context, bands, 1);
    await s.db.collection('installations').insertOne({
      _id: 'TOTHER',
      teamId: 'TOTHER',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TOTHER',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await assert.rejects(s.provider.inspect(foreign, preview._id), /NOT_FOUND/);
    const rows = Array.from({ length: 10000 }, () => s.entry('active', 'UA'));
    await s.db.collection('entries').insertMany(rows);
    const count = await s.db.collection('scoringPolicyProposals').countDocuments();
    await assert.rejects(s.provider.propose(s.context, bands, 1), /CAPACITY_EXCEEDED/);
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments(), count);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
  } finally {
    await s.harness.close();
  }
});
