import { randomUUID } from 'node:crypto';
import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { scoringBandSchema, validateScoringBands } from '../../shared/scoring-bands.ts';
import { assertWorkspaceContext, type WorkspaceContext } from './context.ts';
export const proposedPolicySchema = z.object({
  _id: z.uuid(),
  teamId: z.string().min(1),
  regionId: z.uuid(),
  revision: z.number().int().positive(),
  bands: z.array(scoringBandSchema).min(1),
  authorUserId: z.string().min(1),
  createdAt: z.date(),
  basePolicyId: z.uuid(),
  basePolicyRevision: z.number().int().positive(),
});
export type ProposedScoringPolicy = z.infer<typeof proposedPolicySchema>;
export async function provisionScoringProposalIndexes(db: Db) {
  await db
    .collection('scoringPolicyProposals')
    .createIndexes([{ key: { teamId: 1, regionId: 1, revision: 1 }, unique: true }]);
}
/** Proposed policy history is immutable and separate from the currently applied policy. */
export function createScoringPolicyProposals(db: Db) {
  const policies = db.collection<ProposedScoringPolicy>('scoringPolicyProposals');
  return {
    async save(
      context: WorkspaceContext,
      bands: unknown,
      base: { scoringPolicyId: string; scoringPolicyRevision: number },
      session: ClientSession,
      createdAt: Date,
    ) {
      assertWorkspaceContext(context);
      const validated = validateScoringBands(bands);
      const latest = await policies.findOne(
        { teamId: context.teamId, regionId: context.regionId },
        { session, sort: { revision: -1 } },
      );
      const previous = latest ? proposedPolicySchema.parse(latest) : undefined;
      const policy = proposedPolicySchema.parse({
        _id: randomUUID(),
        teamId: context.teamId,
        regionId: context.regionId,
        revision: Math.max(previous?.revision ?? 0, base.scoringPolicyRevision) + 1,
        bands: validated,
        authorUserId: context.actorUserId,
        createdAt,
        basePolicyId: base.scoringPolicyId,
        basePolicyRevision: base.scoringPolicyRevision,
      });
      await policies.insertOne(policy, { session });
      return policy;
    },
  };
}
