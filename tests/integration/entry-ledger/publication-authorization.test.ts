import assert from 'node:assert/strict';
import test from 'node:test';
import { createGenerationPublication } from '../../../src/modules/entry-ledger/publish-generation.ts';
import { createScoringPreviewProvider } from '../../../src/modules/entry-ledger/scoring-preview.ts';
import { createScoringRecalculations } from '../../../src/modules/entry-ledger/scoring-recalculations.ts';
import { createConfigurationProvider } from '../../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { recalculationDatabase } from '../../fixtures/scoring-recalculations.ts';

test('inherited Slack admins can preview, stage and publish, while demotion preserves publication fences', async () => {
  const s = await recalculationDatabase(2);
  try {
    let workspaceAdmin = true;
    const contexts = createWorkspaceContextProvider(s.db, s.client, 'AAPP', {
      async lookup(c) {
        return {
          ok: true,
          user: { id: c.actorUserId, team_id: c.teamId, deleted: false, is_admin: workspaceAdmin },
        };
      },
    });
    const c = await contexts.resolveWorkspaceContext({
      teamId: 'TONE',
      actorUserId: 'UOTHER',
      appId: 'AAPP',
    });
    const configuration = createConfigurationProvider(
      s.db,
      contexts,
      () => new Date(),
      s.directory,
    );
    const previews = createScoringPreviewProvider({ db: s.db, contexts, configuration });
    const recalculations = createScoringRecalculations({
      db: s.db,
      contexts,
      configuration,
      previews,
    });
    const publication = createGenerationPublication({ db: s.db, contexts, configuration });
    const preview = await previews.propose(c, s.proposal.policy.bands, 1);
    await previews.review(c, preview._id);
    let op = await recalculations.start(
      c,
      preview._id,
      'Inherited admin publication',
      'inherited-admin',
    );
    while (op.status !== 'staged') op = await recalculations.stageNext(c, op._id, 1);
    workspaceAdmin = false;
    await assert.rejects(publication.publishNext(c, op._id), /NOT_FOUND_OR_FORBIDDEN/);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
    assert.equal(
      await s.db.collection('scoringPublications').countDocuments({ operationId: op._id }),
      0,
    );
    assert.equal(
      (await s.db.collection('seasons').findOne({ seasonId: s.seasonId }))
        ?.pendingScoringOperationId,
      op._id,
    );
    workspaceAdmin = true;
    const completed = await publication.publishNext(c, op._id);
    assert.equal(completed.status, 'completed');
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.scoringPolicyId,
      preview.policy._id,
    );
    assert.equal(
      (await s.db.collection('scoringPublications').findOne({ operationId: op._id }))?.actorUserId,
      'UOTHER',
    );
    assert.deepEqual((await s.db.collection('regions').findOne({ teamId: 'TONE' }))?.adminUserIds, [
      'UADMIN',
    ]);
    const entry = await s.db.collection('entries').findOne({ status: 'active' });
    assert.ok(entry);
    assert.equal((await s.entries.getEntry(s.other, entry.entryId)).pointsPerPax, 4);
  } finally {
    await s.harness.close();
  }
});
