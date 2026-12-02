import assert from 'node:assert/strict';
import test from 'node:test';
import { currentScoringPreviewNotice } from '../../../src/modules/entry-ledger/scoring-preview-jobs.ts';

const now = new Date('2026-12-01T12:00:00Z');
const createdAt = new Date(now.getTime() - 1000);
const expiresAt = new Date(now.getTime() + 1000);
test('pending and failed preview requests remain actionable until a later scoring operation supersedes them', () => {
  for (const status of ['pending', 'failed'] as const) {
    assert.equal(currentScoringPreviewNotice({ createdAt, status }, now), true);
    assert.equal(currentScoringPreviewNotice({ createdAt, status, supersededAt: now }, now), false);
  }
});
test('successful receipts require an available, unexpired and uncancelled private preview', () => {
  const request = { createdAt, status: 'succeeded' as const };
  for (const status of ['proposed', 'reviewed'] as const)
    assert.equal(
      currentScoringPreviewNotice({ ...request, preview: { status, expiresAt } }, now),
      true,
    );
  assert.equal(currentScoringPreviewNotice(request, now), false);
  assert.equal(
    currentScoringPreviewNotice({ ...request, preview: { status: 'cancelled', expiresAt } }, now),
    false,
  );
  assert.equal(
    currentScoringPreviewNotice(
      { ...request, preview: { status: 'reviewed', expiresAt: now } },
      now,
    ),
    false,
  );
});
test('activation suppresses its earlier review notice while a later fresh proposal stays visible', () => {
  const request = {
    createdAt,
    status: 'succeeded' as const,
    preview: { status: 'reviewed' as const, expiresAt },
  };
  assert.equal(currentScoringPreviewNotice({ ...request, supersededAt: createdAt }, now), false);
  assert.equal(currentScoringPreviewNotice({ ...request, supersededAt: now }, now), false);
  assert.equal(
    currentScoringPreviewNotice(
      { ...request, supersededAt: new Date(createdAt.getTime() - 1) },
      now,
    ),
    true,
  );
});
