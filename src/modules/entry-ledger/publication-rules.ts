import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { Entry } from './entry-repository.ts';
import {
  type stagedRevisionSchema,
  type stagedScoreSchema,
  stageEntryScore,
} from './recalculation-batches.ts';
import type { Recalculation } from './score-generations.ts';
/** Recompute against the currently published baseline, including archived facts and immutable audit intent. */
export function assertGenerationMatchesFacts(
  entries: Entry[],
  scores: z.infer<typeof stagedScoreSchema>[],
  revisions: z.infer<typeof stagedRevisionSchema>[],
  op: Pick<Recalculation, '_id' | 'desiredPolicy' | 'confirmedBy' | 'reason'>,
  generationId: string,
) {
  const byEntry = new Map(scores.map((s) => [s.entryId, s]));
  const auditByEntry = new Map(revisions.map((r) => [r.entryId, r]));
  if (
    scores.length !== entries.length ||
    revisions.length !== entries.length ||
    byEntry.size !== entries.length ||
    auditByEntry.size !== entries.length
  )
    throw new Error('INCOMPLETE_GENERATION');
  for (const entry of entries) {
    const revision = auditByEntry.get(entry.entryId),
      score = byEntry.get(entry.entryId);
    if (!revision || !score) throw new Error('INCOMPLETE_GENERATION');
    const expected = stageEntryScore(
      entry,
      op.desiredPolicy,
      { operationId: op._id, generationId, actorUserId: op.confirmedBy, reason: op.reason },
      revision.stagedAt,
    );
    if (
      !isDeepStrictEqual(expected.score, score) ||
      !isDeepStrictEqual(expected.revision, revision)
    )
      throw new Error('RECALCULATION_FACTS_CHANGED');
  }
}
