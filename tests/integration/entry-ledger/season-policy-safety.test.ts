import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import { provisionScoreGenerationIndexes } from '../../../src/modules/entry-ledger/score-generations.ts';
import { createScoringPreviewProvider } from '../../../src/modules/entry-ledger/scoring-preview.ts';
import { provisionScoringPreviewIndexes } from '../../../src/modules/entry-ledger/scoring-preview-repository.ts';
import { createScoringRecalculations } from '../../../src/modules/entry-ledger/scoring-recalculations.ts';
import { migrateSeasonPolicy } from '../../../src/modules/entry-ledger/season-policy-migration.ts';
import { provisionScoringProposalIndexes } from '../../../src/modules/workspace-foundation/scoring-policies.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

const bands = (points: number) => [{ minF: -40, maxF: 120, points }];
async function fixture() {
  const s = await manualDatabase();
  await provisionScoreGenerationIndexes(s.db);
  await provisionScoringPreviewIndexes(s.db);
  await provisionScoringProposalIndexes(s.db);
  const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
  const previews = createScoringPreviewProvider({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
  });
  const recalculations = createScoringRecalculations({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
    previews,
  });
  const publication = createGenerationPublication({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
  });
  const entry = (localDate: string, localStartTime = '05:30') => ({
    reference: { aoId: s.aoId, localDate, localStartTime, timezone: 'UTC', paxUserIds: ['UPAX'] },
    temperatureF: '20',
    reason: 'Season policy safety fixture',
  });
  async function start(seasonId: string, points: number, key: string) {
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    const preview = await previews.propose(
      s.context,
      bands(points),
      config.revision,
      `preview:${key}`,
      seasonId,
    );
    await previews.review(s.context, preview._id);
    return recalculations.start(s.context, preview._id, 'Review scoped changes', key);
  }
  async function complete(operationId: string) {
    let op = await recalculations.get(s.context, operationId);
    while (op.status === 'staging') op = await recalculations.stageNext(s.context, op._id, 1);
    while (op.status === 'staged' || op.status === 'publishing')
      op = await publication.publishNext(s.context, op._id);
    assert.equal(op.status, 'completed');
    return op;
  }
  async function october() {
    return s.seasons.configureSeason(
      s.context,
      {
        selector: 'october',
        label: 'October',
        startDate: '2026-10-01',
        endDate: '2026-10-31',
        timezone: 'UTC',
      },
      undefined,
      'create-october',
      'Configure an independent season',
    );
  }
  return { ...s, backend, previews, recalculations, publication, entry, start, complete, october };
}

test('a pending scoped generation rejects lock and date edits without stranding publication', async () => {
  const s = await fixture();
  try {
    await s.entries.saveEntry(s.context, s.entry('2026-11-23'), 0, 1, 'initial-entry');
    const op = await s.start(s.seasonId, 8, 'scoped-operation');
    const before = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(before);
    await assert.rejects(
      s.seasons.previewSeasonLock(s.context, before.seasonId, true),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.seasons.setSeasonLock(
        s.context,
        before.seasonId,
        true,
        before.version,
        'lock-during-scoped',
        'Do not strand the generation',
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    await assert.rejects(
      s.seasons.configureSeason(
        s.context,
        {
          selector: before.selector,
          label: 'Changed during scoring',
          startDate: before.startDate,
          endDate: before.endDate,
          timezone: before.timezone,
        },
        before.version,
        'date-during-scoped',
        'Do not invalidate the captured season',
        before.seasonId,
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    assert.deepEqual(
      await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId),
      before,
    );
    await s.complete(op._id);
  } finally {
    await s.harness.close();
  }
});

test('standalone season removal cannot remove an empty season with a pending generation', async () => {
  const s = await fixture();
  try {
    const second = await s.october();
    const snapshot = await s.backend.load(s.context);
    assert.ok(snapshot.configuration);
    const op = await s.start(second.seasonId, 9, 'empty-scoped-operation');
    const before = await s.seasons.repository.get(
      s.context.teamId,
      s.context.regionId,
      second.seasonId,
    );
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.backend.save(
          s.context,
          {
            group: 'seasons',
            configuration: snapshot.configuration!,
            expectedRevision: snapshot.configuration!.revision,
            expectedSeasons: snapshot.seasons.map((season) => ({
              id: season.id,
              version: season.version,
            })),
            seasons: snapshot.seasons.filter((season) => season.id !== second.seasonId),
          },
          session,
        ),
      ),
      /SCORING_UPDATE_IN_PROGRESS/,
    );
    assert.deepEqual(
      await s.seasons.repository.get(s.context.teamId, s.context.regionId, second.seasonId),
      before,
    );
    await s.complete(op._id);
  } finally {
    await s.harness.close();
  }
});

test('two open seasons stage and publish independently while another locked season stays byte-for-byte unchanged', async () => {
  const s = await fixture();
  try {
    const second = await s.october();
    const third = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'september',
        label: 'September',
        startDate: '2026-09-01',
        endDate: '2026-09-30',
        timezone: 'UTC',
      },
      undefined,
      'create-september',
      'Historical locked season',
    );
    await s.seasons.setSeasonLock(
      s.context,
      third.seasonId,
      true,
      third.version,
      'lock-september',
      'Retain historical season',
    );
    const locked = await s.db.collection('seasons').findOne({ seasonId: third.seasonId });
    const firstEntry = await s.entries.saveEntry(
      s.context,
      s.entry('2026-11-23'),
      0,
      1,
      'first-entry',
    );
    const secondEntry = await s.entries.saveEntry(
      s.context,
      s.entry('2026-10-23'),
      0,
      1,
      'second-entry',
    );
    const config = await s.configuration.rawConfiguration(s.context);
    const firstOp = await s.start(s.seasonId, 3, 'first-policy');
    const secondOp = await s.start(second.seasonId, 11, 'second-policy');
    assert.equal((await s.recalculations.stageNext(s.context, firstOp._id, 1)).status, 'staged');
    assert.equal((await s.recalculations.stageNext(s.context, secondOp._id, 1)).status, 'staged');
    await s.complete(secondOp._id);
    assert.equal((await s.entries.getEntry(s.context, firstEntry.entryId))?.pointsPerPax, 2);
    assert.equal((await s.entries.getEntry(s.context, secondEntry.entryId))?.pointsPerPax, 11);
    await s.complete(firstOp._id);
    assert.equal((await s.entries.getEntry(s.context, firstEntry.entryId))?.pointsPerPax, 3);
    assert.equal((await s.entries.getEntry(s.context, secondEntry.entryId))?.pointsPerPax, 11);
    assert.deepEqual(
      await s.db.collection('seasons').findOne({ seasonId: third.seasonId }),
      locked,
    );
    assert.deepEqual(await s.configuration.rawConfiguration(s.context), config);
    const thirdEntry = await s.entries.saveEntry(
      s.context,
      s.entry('2026-10-23', '06:30'),
      0,
      1,
      'second-after-publication',
    );
    assert.equal((await s.entries.getEntry(s.context, thirdEntry.entryId))?.pointsPerPax, 11);
  } finally {
    await s.harness.close();
  }
});

test('legacy locked seasons retain their actual historical bands and points through repeated migration and unlock', async () => {
  const s = await fixture();
  try {
    const second = await s.october();
    const saved = await s.entries.saveEntry(
      s.context,
      s.entry('2026-10-23'),
      0,
      1,
      'historical-entry',
    );
    const policyId = randomUUID();
    await s.db.collection('scoringPolicies').insertOne({
      _id: policyId as never,
      teamId: s.context.teamId,
      regionId: s.context.regionId,
      revision: 2,
      bands: bands(7),
      confirmedBy: 'UADMIN',
      confirmedAt: s.now,
    });
    await s.db.collection('entries').updateOne(
      { entryId: saved.entryId },
      {
        $set: {
          scoringPolicyId: policyId,
          scoringPolicyRevision: 2,
          pointsPerPax: 7,
          generationId: `policy:${policyId}`,
        },
      },
    );
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: second.seasonId }, { $unset: { scoring: '' } });
    await s.seasons.setSeasonLock(
      s.context,
      second.seasonId,
      true,
      second.version,
      'lock-historical',
      'Preserve actual published history',
    );
    const beforeEntries = await s.db.collection('entries').find({}).toArray();
    const beforeRevisions = await s.db.collection('entryRevisions').find({}).toArray();
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    const migrated = await s.contexts.withAdminCommit(s.context, async (session) => {
      const legacy = await s.seasons.repository.get(
        s.context.teamId,
        s.context.regionId,
        second.seasonId,
        session,
      );
      assert.ok(legacy);
      const first = await migrateSeasonPolicy(
        s.db,
        s.context,
        legacy,
        config,
        session,
        s.configuration.readScoringPolicy,
      );
      const again = await migrateSeasonPolicy(
        s.db,
        s.context,
        first,
        config,
        session,
        s.configuration.readScoringPolicy,
      );
      assert.deepEqual(again, first);
      return first;
    });
    assert.equal(migrated.locked, true);
    assert.deepEqual(migrated.scoring.applied.bands, bands(7));
    assert.deepEqual(migrated.scoring.desired, migrated.scoring.applied);
    assert.deepEqual(await s.db.collection('entries').find({}).toArray(), beforeEntries);
    assert.deepEqual(await s.db.collection('entryRevisions').find({}).toArray(), beforeRevisions);
    const unlocked = await s.seasons.setSeasonLock(
      s.context,
      second.seasonId,
      false,
      migrated.version,
      'unlock-historical',
      'Unlock without adopting another season policy',
    );
    assert.deepEqual(unlocked.scoring?.applied.bands, bands(7));
    const newEntry = await s.entries.saveEntry(
      s.context,
      s.entry('2026-10-23', '06:30'),
      0,
      config.revision,
      'new-historical',
    );
    assert.equal((await s.entries.getEntry(s.context, newEntry.entryId))?.pointsPerPax, 7);
  } finally {
    await s.harness.close();
  }
});

test('a private entry form opened before season publication must review the new policy before saving', async () => {
  const s = await fixture();
  try {
    const opened = await s.capture.open(s.context, 'CAO', s.slack);
    const values = {
      ...s.values,
      localDate: '2026-11-23',
      localStartTime: '05:30',
      temperatureF: '20',
    };
    const raw = s.state(values, opened.draft.timeGeneration);
    const op = await s.start(s.seasonId, 13, 'publish-after-entry-open');
    await s.complete(op._id);
    const queued = await s.capture.submit(
      s.context,
      opened.draft._id,
      opened.draft.version,
      raw,
      'VSTALE',
    );
    assert.ok(queued.operationKey);
    await assert.rejects(
      s.capture.process(s.context, queued._id, queued.operationKey, s.slack),
      /REVIEW_SCORING_POLICY_REQUIRED/,
    );
    assert.equal(await s.db.collection('entries').countDocuments({}), 0);
    const retained = await s.drafts.get(s.context, queued._id);
    assert.equal(retained.status, 'editing');
    assert.equal(retained.values.temperatureF, '20');
    assert.equal(retained.values.localDate, '2026-11-23');
    const view = await s.capture.review(s.context, retained._id, retained.version, raw);
    assert.match(JSON.stringify(view), /13 points per PAX/);
    const reviewed = await s.drafts.get(s.context, retained._id);
    const accepted = await s.capture.submit(
      s.context,
      reviewed._id,
      reviewed.version,
      raw,
      'VREVIEWED',
    );
    assert.ok(accepted.operationKey);
    const saved = await s.capture.process(s.context, accepted._id, accepted.operationKey, s.slack);
    assert.equal(saved.entry?.pointsPerPax, 13);
  } finally {
    await s.harness.close();
  }
});

test('season policy proposals and operations cannot be inspected or applied from another tenant', async () => {
  const s = await fixture();
  try {
    const config = await s.configuration.rawConfiguration(s.context);
    assert.ok(config);
    const preview = await s.previews.propose(
      s.context,
      bands(6),
      config.revision,
      'tenant-scoped-preview',
      s.seasonId,
    );
    await s.previews.review(s.context, preview._id);
    const op = await s.recalculations.start(
      s.context,
      preview._id,
      'Apply in the owning tenant only',
      'tenant-scoped-apply',
    );
    await s.db.collection('installations').insertOne({
      _id: 'TFOREIGN' as never,
      teamId: 'TFOREIGN',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TFOREIGN',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await s.db.collection('regionConfigurations').insertOne({
      ...config,
      _id: 'TFOREIGN' as never,
      teamId: 'TFOREIGN',
      regionId: foreign.regionId,
    });
    await assert.rejects(
      s.previews.propose(foreign, bands(99), config.revision, 'foreign-proposal', s.seasonId),
      /SEASON_NOT_FOUND/,
    );
    await assert.rejects(s.previews.inspect(foreign, preview._id), /SCORING_PREVIEW_NOT_FOUND/);
    await assert.rejects(s.recalculations.get(foreign, op._id), /RECALCULATION_NOT_FOUND/);
    await assert.rejects(s.publication.publishNext(foreign, op._id), /RECALCULATION_NOT_FOUND/);
    assert.equal(
      await s.db.collection('scoringPolicyProposals').countDocuments({ teamId: 'TFOREIGN' }),
      0,
    );
    await s.complete(op._id);
  } finally {
    await s.harness.close();
  }
});

test('season detail and band changes remain private through Cancel and staging, then publish with one audit', async () => {
  const s = await fixture();
  try {
    const receipt = await s.entries.saveEntry(
      s.context,
      s.entry('2026-11-23'),
      0,
      1,
      'entry-before-details',
    );
    const before = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(before);
    const edit = {
      selector: before.selector,
      label: 'Reviewed winter',
      startDate: '2026-11-10',
      endDate: '2026-12-20',
      timezone: before.timezone,
    };
    const cancelled = await s.previews.propose(
      s.context,
      bands(9),
      1,
      'cancel-details-preview',
      s.seasonId,
      undefined,
      undefined,
      edit,
    );
    assert.deepEqual(cancelled.seasonEdit, edit);
    await s.previews.cancel(s.context, cancelled._id);
    assert.deepEqual(
      await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId),
      before,
    );
    assert.equal((await s.entries.getEntry(s.context, receipt.entryId))?.pointsPerPax, 2);
    const preview = await s.previews.propose(
      s.context,
      bands(9),
      1,
      'apply-details-preview',
      s.seasonId,
      undefined,
      undefined,
      edit,
    );
    await s.previews.review(s.context, preview._id);
    const beforeAudits = await s.db.collection('seasonAudit').countDocuments({});
    let op = await s.recalculations.start(
      s.context,
      preview._id,
      'Change this season together',
      'apply-details',
    );
    assert.deepEqual(op.seasonEdit, edit);
    while (op.status === 'staging') op = await s.recalculations.stageNext(s.context, op._id, 1);
    const staged = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(staged);
    assert.equal(staged.label, before.label);
    assert.equal(staged.startDate, before.startDate);
    assert.equal(staged.endDate, before.endDate);
    assert.deepEqual(staged.scoring?.applied, before.scoring?.applied);
    assert.equal((await s.entries.getEntry(s.context, receipt.entryId))?.pointsPerPax, 2);
    assert.equal(await s.db.collection('seasonAudit').countDocuments({}), beforeAudits);
    await s.complete(op._id);
    const after = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(after);
    assert.equal(after.label, edit.label);
    assert.equal(after.startDate, edit.startDate);
    assert.equal(after.endDate, edit.endDate);
    assert.deepEqual(after.scoring?.applied.bands, bands(9));
    assert.deepEqual(after.scoring?.desired, after.scoring?.applied);
    assert.equal((await s.entries.getEntry(s.context, receipt.entryId))?.pointsPerPax, 9);
    const audits = await s.db
      .collection('seasonAudit')
      .find({ operationKey: `scoring-details:${op._id}` })
      .toArray();
    assert.equal(audits.length, 1);
    assert.equal(audits[0].before.label, before.label);
    assert.equal(audits[0].before.startDate, before.startDate);
    assert.equal(audits[0].after.label, edit.label);
    assert.equal(audits[0].after.startDate, edit.startDate);
    assert.deepEqual(audits[0].after.scoring.applied.bands, bands(9));
    assert.equal(audits[0].reason, 'Change this season together');
    assert.equal(await s.db.collection('seasonAudit').countDocuments({}), beforeAudits + 1);
  } finally {
    await s.harness.close();
  }
});

test('combined season and scoring previews reject retained-entry exclusion and overlapping dates', async () => {
  const s = await fixture();
  try {
    await s.october();
    await s.entries.saveEntry(s.context, s.entry('2026-11-23'), 0, 1, 'retained-detail-entry');
    const before = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(before);
    const edit = {
      selector: before.selector,
      label: before.label,
      startDate: before.startDate,
      endDate: before.endDate,
      timezone: before.timezone,
    };
    await assert.rejects(
      s.previews.propose(
        s.context,
        bands(15),
        1,
        'exclude-retained',
        s.seasonId,
        undefined,
        undefined,
        { ...edit, startDate: '2026-11-24' },
      ),
      /SEASON_RETAINED_ENTRIES/,
    );
    await assert.rejects(
      s.previews.propose(
        s.context,
        bands(15),
        1,
        'overlap-existing',
        s.seasonId,
        undefined,
        undefined,
        { ...edit, startDate: '2026-10-20' },
      ),
      /SEASON_OVERLAP/,
    );
    assert.deepEqual(
      await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId),
      before,
    );
    assert.equal(await s.db.collection('scoringPreviews').countDocuments({}), 0);
    assert.equal(await s.db.collection('scoringRecalculations').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});

test('a competing interval added after combined preview invalidates Apply without capturing fences', async () => {
  const s = await fixture();
  try {
    await s.entries.saveEntry(s.context, s.entry('2026-11-23'), 0, 1, 'catalog-race-entry');
    const before = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(before);
    const edit = {
      selector: before.selector,
      label: 'Extended winter',
      startDate: before.startDate,
      endDate: '2027-01-15',
      timezone: before.timezone,
    };
    const preview = await s.previews.propose(
      s.context,
      bands(12),
      1,
      'catalog-race-preview',
      s.seasonId,
      undefined,
      undefined,
      edit,
    );
    await s.previews.review(s.context, preview._id);
    await s.seasons.configureSeason(
      s.context,
      {
        selector: 'new-january',
        label: 'New January',
        startDate: '2027-01-01',
        endDate: '2027-01-31',
        timezone: before.timezone,
      },
      undefined,
      'catalog-race-new-season',
      'Add independent January season',
    );
    await assert.rejects(
      s.recalculations.start(
        s.context,
        preview._id,
        'Do not overlap a newly configured season',
        'catalog-race-apply',
      ),
      /SEASON_OVERLAP|SCORING_PREVIEW_STALE/,
    );
    assert.deepEqual(
      await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId),
      before,
    );
    assert.equal(await s.db.collection('scoringRecalculations').countDocuments({}), 0);
    assert.equal(
      await s.db
        .collection('seasonCatalogs')
        .countDocuments({ pendingScoringOperationId: { $exists: true } }),
      0,
    );
  } finally {
    await s.harness.close();
  }
});

test('legacy private drafts without a season policy proof retain their inputs and require current scoring review', async () => {
  const s = await fixture();
  try {
    const opened = await s.capture.open(s.context, 'CAO', s.slack);
    await s.db
      .collection('entryDrafts')
      .updateOne({ _id: opened.draft._id as never }, { $unset: { reviewedScoring: '' } });
    const legacy = await s.drafts.get(s.context, opened.draft._id);
    assert.equal(legacy.reviewedScoring, undefined);
    const op = await s.start(s.seasonId, 14, 'publish-after-legacy-open');
    await s.complete(op._id);
    const values = {
      ...s.values,
      localDate: '2026-11-23',
      localStartTime: '05:30',
      temperatureF: '20',
    };
    const raw = s.state(values, legacy.timeGeneration);
    const queued = await s.capture.submit(s.context, legacy._id, legacy.version, raw, 'VLEGACY');
    assert.ok(queued.operationKey);
    await assert.rejects(
      s.capture.process(s.context, queued._id, queued.operationKey, s.slack),
      /REVIEW_SCORING_POLICY_REQUIRED/,
    );
    assert.equal(await s.db.collection('entries').countDocuments({}), 0);
    const retained = await s.drafts.get(s.context, legacy._id);
    assert.equal(retained.status, 'editing');
    assert.equal(retained.values.temperatureF, '20');
    assert.deepEqual(retained.values.paxUserIds, values.paxUserIds);
    assert.equal(retained.values.localDate, '2026-11-23');
    const view = await s.capture.review(s.context, retained._id, retained.version, raw);
    assert.match(JSON.stringify(view), /14 points per PAX/);
    const reviewed = await s.drafts.get(s.context, legacy._id);
    assert.ok(reviewed.reviewedScoring);
    const accepted = await s.capture.submit(
      s.context,
      reviewed._id,
      reviewed.version,
      raw,
      'VLEGACYREVIEWED',
    );
    assert.ok(accepted.operationKey);
    const saved = await s.capture.process(s.context, accepted._id, accepted.operationKey, s.slack);
    assert.equal(saved.entry?.pointsPerPax, 14);
  } finally {
    await s.harness.close();
  }
});

test('legacy pending regional work exposes a locked season’s historical bands without persisting migration or changing fences', async () => {
  const s = await fixture();
  try {
    await s.october();
    const third = await s.seasons.configureSeason(
      s.context,
      {
        selector: 'legacy-september',
        label: 'Legacy September',
        startDate: '2026-09-01',
        endDate: '2026-09-30',
        timezone: 'UTC',
      },
      undefined,
      'legacy-september',
      'Historical locked season',
    );
    await s.seasons.setSeasonLock(
      s.context,
      third.seasonId,
      true,
      third.version,
      'lock-legacy-september',
      'Retain historical policy',
    );
    const historicalPolicyId = randomUUID();
    await s.db.collection('scoringPolicies').insertOne({
      _id: historicalPolicyId as never,
      teamId: s.context.teamId,
      regionId: s.context.regionId,
      revision: 2,
      bands: bands(7),
      confirmedBy: 'UADMIN',
      confirmedAt: s.now,
    });
    await s.db.collection('seasons').updateOne(
      { seasonId: third.seasonId },
      {
        $set: {
          publishedScoring: {
            generationId: 'legacy-locked-generation',
            scoringPolicyId: historicalPolicyId,
            scoringPolicyRevision: 2,
          },
        },
        $unset: { scoring: '' },
      },
    );
    const operationId = randomUUID();
    await s.db.collection('regionConfigurations').updateOne(
      { teamId: s.context.teamId },
      {
        $set: {
          scoringUpdate: {
            operationId,
            desiredPolicyId: randomUUID(),
            desiredPolicyRevision: 3,
            status: 'staging',
          },
        },
      },
    );
    await s.db
      .collection('seasons')
      .updateOne({ seasonId: s.seasonId }, { $set: { pendingScoringOperationId: operationId } });
    const beforeSeasons = await s.db.collection('seasons').find({}).sort({ seasonId: 1 }).toArray();
    const beforeConfiguration = await s.db
      .collection('regionConfigurations')
      .findOne({ teamId: s.context.teamId });
    const snapshot = await s.backend.load(s.context);
    const locked = snapshot.seasons.find((season) => season.id === third.seasonId);
    assert.ok(locked);
    assert.equal(locked.locked, true);
    assert.deepEqual(locked.scoringBands, bands(7));
    assert.deepEqual(
      snapshot.seasons.find((season) => season.id === s.seasonId)?.scoringBands,
      bands(2),
    );
    assert.deepEqual(
      await s.db.collection('seasons').find({}).sort({ seasonId: 1 }).toArray(),
      beforeSeasons,
    );
    assert.deepEqual(
      await s.db.collection('regionConfigurations').findOne({ teamId: s.context.teamId }),
      beforeConfiguration,
    );
    assert.equal(
      await s.db.collection('seasons').countDocuments({ scoring: { $exists: true } }),
      0,
    );
  } finally {
    await s.harness.close();
  }
});

test('a direct scoped season-details save migrates published bands before changing metadata', async () => {
  const s = await fixture();
  try {
    const old = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.ok(old);
    const policyId = randomUUID();
    await s.db.collection('scoringPolicies').insertOne({
      _id: policyId as never,
      teamId: s.context.teamId,
      regionId: s.context.regionId,
      revision: 2,
      bands: bands(7),
      confirmedBy: 'UADMIN',
      confirmedAt: s.now,
    });
    const pointer = {
      generationId: 'recorded-generation',
      scoringPolicyId: policyId,
      scoringPolicyRevision: 2,
    };
    await s.db
      .collection('seasons')
      .updateOne(
        { seasonId: s.seasonId },
        { $set: { publishedScoring: pointer }, $unset: { scoring: '' } },
      );
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.backend.save(
        s.context,
        {
          group: 'seasons',
          selectedSeasonId: s.seasonId,
          configuration: s.config,
          seasons: [
            {
              id: old.seasonId,
              selector: old.selector,
              label: 'Renamed history',
              startDate: old.startDate,
              endDate: old.endDate,
              version: old.version,
              locked: old.locked,
            },
          ],
          expectedRevision: 1,
          expectedSeasons: [{ id: old.seasonId, version: old.version }],
        },
        session,
      ),
    );
    const saved = await s.seasons.repository.get(s.context.teamId, s.context.regionId, s.seasonId);
    assert.equal(saved?.label, 'Renamed history');
    assert.deepEqual(saved?.scoring?.applied.bands, bands(7));
    assert.deepEqual(saved?.publishedScoring, pointer);
  } finally {
    await s.harness.close();
  }
});
