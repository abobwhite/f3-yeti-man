import { provisionScoreGenerationIndexes } from '../../src/modules/entry-ledger/score-generations.ts';
import { createScoringPreviewProvider } from '../../src/modules/entry-ledger/scoring-preview.ts';
import { provisionScoringPreviewIndexes } from '../../src/modules/entry-ledger/scoring-preview-repository.ts';
import { createScoringRecalculations } from '../../src/modules/entry-ledger/scoring-recalculations.ts';
import { provisionScoringProposalIndexes } from '../../src/modules/workspace-foundation/scoring-policies.ts';
import { manualDatabase } from './manual-database.ts';
export async function recalculationDatabase(count = 7) {
  const s = await manualDatabase();
  await provisionScoreGenerationIndexes(s.db);
  await provisionScoringPreviewIndexes(s.db);
  await provisionScoringProposalIndexes(s.db);
  s.configuration.registerHistoryCheck(
    async (c, session) =>
      !!(await s.db
        .collection('entries')
        .findOne({ teamId: c.teamId, regionId: c.regionId }, { session })),
  );
  const input = {
    reference: {
      aoId: s.aoId,
      localDate: '2026-11-23',
      localStartTime: '05:30',
      timezone: 'UTC',
      paxUserIds: ['UPAX'],
    },
    temperatureF: '20',
    reason: 'Fixture entry',
  };
  for (let i = 0; i < count; i++)
    await s.entries.saveEntry(
      s.context,
      {
        ...input,
        reference: { ...input.reference, localStartTime: `05:${String(30 + i).padStart(2, '0')}` },
      },
      0,
      1,
      `entry:${i}`,
    );
  // Isolated archived retained fixture; production archive controls belong to T31.
  const first = await s.db.collection('entries').findOne({});
  if (first)
    await s.db
      .collection('entries')
      .updateOne({ _id: first._id }, { $set: { status: 'archived' } });
  // This fixture exercises pre-upgrade regional jobs; scoped policies have dedicated fixtures.
  await s.db.collection('seasons').updateMany({}, { $unset: { scoring: '' } });
  const previews = createScoringPreviewProvider({
    db: s.db,
    contexts: s.contexts,
    configuration: s.configuration,
  });
  const recalculations = () =>
    createScoringRecalculations({
      db: s.db,
      contexts: s.contexts,
      configuration: s.configuration,
      previews,
    });
  const proposal = await previews.propose(s.context, [{ minF: -40, maxF: 120, points: 4 }], 1);
  await previews.review(s.context, proposal._id);
  return { ...s, input, previews, proposal, recalculations };
}
