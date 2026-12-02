import assert from 'node:assert/strict';
import test from 'node:test';
import { createScoringPreviewProvider } from '../../../src/modules/entry-ledger/scoring-preview.ts';
import {
  createScoringPreviewJobs,
  provisionScoringPreviewJobIndexes,
} from '../../../src/modules/entry-ledger/scoring-preview-jobs.ts';
import { provisionScoringPreviewIndexes } from '../../../src/modules/entry-ledger/scoring-preview-repository.ts';
import type { Operation } from '../../../src/modules/workspace-foundation/operations.ts';
import { provisionScoringProposalIndexes } from '../../../src/modules/workspace-foundation/scoring-policies.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

const bands = [{ minF: -40, maxF: 120, points: 4 }];
async function fixture() {
  const s = await manualDatabase();
  await provisionScoringPreviewIndexes(s.db);
  await provisionScoringProposalIndexes(s.db);
  await provisionScoringPreviewJobIndexes(s.db);
  const published: string[] = [];
  let publishFails = false;
  let operationStartedAt: Date | undefined;
  const provider = () =>
    createScoringPreviewProvider({
      db: s.db,
      contexts: s.contexts,
      configuration: s.configuration,
    });
  const make = (scoring = provider(), operations = s.operations) =>
    createScoringPreviewJobs({
      db: s.db,
      appId: 'AAPP',
      contexts: s.contexts,
      operations,
      scoring,
      latestOperationUpdatedAt: async () => operationStartedAt,
      publishOutcome: async (_c, notice) => {
        if (publishFails) throw new Error('NETWORK');
        published.push(notice);
      },
    });
  const job = async (requestId: string) => {
    const value = await s.db
      .collection<Operation>('operationalJobs')
      .findOne({ payloadRef: requestId });
    assert.ok(value);
    return value;
  };
  return {
    ...s,
    published,
    provider,
    make,
    job,
    failPublish: (value: boolean) => {
      publishFails = value;
    },
    supersede: (value: Date | undefined) => {
      operationStartedAt = value;
    },
  };
}

test('scoring intents and enqueue commit atomically; duplicate submissions preserve one tenant/actor-bound request', async () => {
  const s = await fixture();
  try {
    const jobs = s.make();
    const failed = s.make(s.provider(), {
      ...s.operations,
      enqueue: async () => {
        throw new Error('QUEUE_DOWN');
      },
    });
    await assert.rejects(
      failed.queueProposal(s.context, { requestId: 'failed', revision: 1, bands }),
      /QUEUE_DOWN/,
    );
    assert.equal(await s.db.collection('scoringPreviewRequests').countDocuments({}), 0);
    const request = await jobs.queueProposal(s.context, {
      requestId: 'view-one',
      revision: 1,
      bands,
    });
    const repeat = await jobs.queueProposal(s.context, {
      requestId: 'view-one',
      revision: 1,
      bands,
    });
    assert.equal(repeat._id, request._id);
    assert.equal(await s.db.collection('scoringPreviewRequests').countDocuments({}), 1);
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'scoring-preview' }),
      1,
    );
    await assert.rejects(
      jobs.queueProposal(s.context, {
        requestId: 'view-one',
        revision: 1,
        bands: [{ minF: -40, maxF: 120, points: 3 }],
      }),
      /REQUEST_CONFLICT/,
    );
    await assert.rejects(
      jobs.queueReview(s.other, { requestId: 'foreign-actor', previewId: crypto.randomUUID() }),
      /FORBIDDEN/,
    );
    assert.match((await jobs.latestOutcome(s.context)) ?? '', /pending/);
    await s.db
      .collection('operationalJobs')
      .updateOne({ payloadRef: request._id }, { $set: { status: 'failed' } });
    assert.match((await jobs.latestOutcome(s.context)) ?? '', /did not complete|Reopen/);
    assert.equal(await s.db.collection('scoringPreviews').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});

test('Home hides cancelled, expired and superseded preview receipts and stale worker replays cannot announce them as ready', async () => {
  const s = await fixture();
  try {
    const jobs = s.make();
    const request = await jobs.queueProposal(s.context, {
      requestId: 'cancel-notice',
      revision: 1,
      bands,
    });
    const job = await s.job(request._id);
    assert.equal((await jobs.worker(job)).status, 'succeeded');
    assert.match((await jobs.latestOutcome(s.context)) ?? '', /preview is ready/);
    const preview = await s.provider().latest(s.context);
    assert.ok(preview);
    await s.provider().cancel(s.context, preview._id);
    assert.equal(await jobs.latestOutcome(s.context), undefined);
    assert.equal((await jobs.worker(job)).status, 'succeeded');
    assert.match(s.published.at(-1) ?? '', /no longer current/);
    const next = await jobs.queueProposal(s.context, {
      requestId: 'superseded-notice',
      revision: 1,
      bands,
    });
    const nextJob = await s.job(next._id);
    assert.equal((await jobs.worker(nextJob)).status, 'succeeded');
    s.supersede(new Date());
    assert.equal(await jobs.latestOutcome(s.context), undefined);
    assert.equal((await jobs.worker(nextJob)).status, 'succeeded');
    assert.match(s.published.at(-1) ?? '', /no longer current/);
    s.supersede(undefined);
    const latest = await s.provider().latest(s.context);
    assert.ok(latest);
    await s.db
      .collection('scoringPreviews')
      .updateOne({ _id: latest._id }, { $set: { expiresAt: new Date(0) } });
    assert.equal(await jobs.latestOutcome(s.context), undefined);
    assert.equal(await s.db.collection('scoringPreviews').countDocuments({}), 2);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 1);
  } finally {
    await s.harness.close();
  }
});

test('worker restart and lost publication/request acknowledgements never duplicate proposals or reviewed effects', async () => {
  const s = await fixture();
  try {
    const jobs = s.make();
    const request = await jobs.queueProposal(s.context, { requestId: 'one', revision: 1, bands });
    const job = await s.job(request._id);
    s.failPublish(true);
    assert.equal((await jobs.worker(job)).status, 'pending');
    assert.equal(await s.db.collection('scoringPreviews').countDocuments({}), 1);
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments({}), 1);
    await assert.rejects(
      s.provider().propose(s.context, [{ minF: -40, maxF: 120, points: 7 }], 1, job.operationKey),
      /SCORING_OPERATION_CONFLICT/,
    );
    s.failPublish(false);
    assert.equal((await s.make().worker(job)).status, 'succeeded');
    assert.match((await s.make().latestOutcome(s.context)) ?? '', /preview is ready/);
    const preview = await s.provider().latest(s.context);
    assert.ok(preview);
    await s.db
      .collection('scoringPreviewRequests')
      .updateOne(
        { _id: request._id },
        { $set: { status: 'pending' }, $unset: { notice: '', resultRef: '' } },
      );
    assert.equal((await s.make().worker(job)).status, 'succeeded');
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments({}), 1);
    const review = await jobs.queueReview(s.context, {
      requestId: 'review-one',
      previewId: preview._id,
    });
    const reviewJob = await s.job(review._id);
    assert.equal((await jobs.worker(reviewJob)).status, 'succeeded');
    await s.db
      .collection('scoringPreviewRequests')
      .updateOne(
        { _id: review._id },
        { $set: { status: 'pending' }, $unset: { notice: '', resultRef: '' } },
      );
    await s.db
      .collection('regionConfigurations')
      .updateOne({ teamId: 'TONE' }, { $inc: { revision: 1 } });
    assert.equal((await s.make().worker(reviewJob)).status, 'succeeded');
    assert.equal((await s.provider().latest(s.context))?.status, 'reviewed');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.scoringPolicyRevision, 1);
    assert.equal(await s.db.collection('entryRevisions').countDocuments({}), 0);
    assert.ok(s.published.every((notice) => notice.includes('have not changed')));
  } finally {
    await s.harness.close();
  }
});

test('worker reports stale requests without activating policies and retries transient provider failures', async () => {
  const s = await fixture();
  try {
    const jobs = s.make();
    const stale = await jobs.queueProposal(s.context, { requestId: 'stale', revision: 9, bands });
    assert.equal((await jobs.worker(await s.job(stale._id))).status, 'failed');
    assert.match((await jobs.latestOutcome(s.context)) ?? '', /changed/);
    assert.equal(await s.db.collection('scoringPolicyProposals').countDocuments({}), 0);
    const retry = await jobs.queueProposal(s.context, { requestId: 'retry', revision: 1, bands });
    const bad = s.make({
      ...s.provider(),
      propose: async () => {
        throw new Error('TRANSIENT_DATABASE');
      },
    });
    assert.equal((await bad.worker(await s.job(retry._id))).status, 'pending');
    assert.equal((await s.make().worker(await s.job(retry._id))).status, 'succeeded');
    const foreign = { ...(await s.job(retry._id)), regionId: crypto.randomUUID() };
    assert.equal((await jobs.worker(foreign)).resultCode, 'SCORING_REQUEST_NOT_FOUND');
    assert.equal(
      (await jobs.worker({ ...(await s.job(retry._id)), operationKey: 'wrong' })).resultCode,
      'SCORING_REQUEST_CONFLICT',
    );
  } finally {
    await s.harness.close();
  }
});
