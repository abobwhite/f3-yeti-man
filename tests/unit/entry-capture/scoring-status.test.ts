import assert from 'node:assert/strict';
import test from 'node:test';
import type { EntryDraft } from '../../../src/modules/entry-capture/drafts.ts';
import { createManualCapture } from '../../../src/modules/entry-capture/manual-command.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

async function fixture() {
  const f = manualFixture();
  let draft: EntryDraft = { ...f.draft, errorCode: 'SCORING_UPDATE_IN_PROGRESS' };
  let pending = true;
  let writes = 0;
  const contexts = createWorkspaceContextProvider(
    {
      collection: (name: string) => ({
        findOne: async () =>
          name === 'installations'
            ? {
                _id: draft.teamId,
                teamId: draft.teamId,
                appId: 'AAPP',
                installerUserId: draft.actorUserId,
                active: true,
                botToken: {},
              }
            : {
                _id: draft.teamId,
                teamId: draft.teamId,
                regionId: draft.regionId,
                adminUserIds: [draft.actorUserId],
              },
        updateOne: async () => ({ matchedCount: 1 }),
      }),
    } as never,
    {} as never,
    'AAPP',
  );
  const context = await contexts.resolveWorkspaceContext({
    teamId: draft.teamId,
    actorUserId: draft.actorUserId,
    appId: 'AAPP',
  });
  const capture = createManualCapture({
    drafts: {
      get: async () => draft,
      replace: async (_c: unknown, previous: EntryDraft, next: EntryDraft) => {
        assert.equal(previous.version, draft.version);
        draft = next;
      },
    } as never,
    configuration: {
      assertConfigured: async () => ({
        ...f.config,
        ...(pending
          ? {
              scoringUpdate: {
                operationId: f.draft._id,
                desiredPolicyId: f.config.scoringPolicyId,
                desiredPolicyRevision: 2,
                status: 'staging' as const,
              },
            }
          : {}),
      }),
    },
    entries: {
      getSaveReceipt: async () => undefined,
      saveEntry: async () => {
        writes++;
        throw new Error('UNEXPECTED_ENTRY_WRITE');
      },
    } as never,
    assertActive: async () => undefined,
    enqueue: async () => undefined,
    now: () => f.now,
  });
  return {
    f,
    capture,
    context,
    get: () => draft,
    complete: () => {
      pending = false;
    },
    writes: () => writes,
    queue: () => {
      draft = { ...draft, status: 'queued', operationKey: 'operation' };
    },
  };
}

test('review during pending scoring preserves private values and review requirement until publication', async () => {
  const s = await fixture();
  const values = { ...s.f.values, temperatureF: '-10', paxUserIds: ['UPAX', 'UOTHER'] };
  const view = await s.capture.review(
    s.context as never,
    s.get()._id,
    s.get().version,
    s.f.state(values),
  );
  assert.deepEqual(s.get().values, values);
  assert.equal(s.get().errorCode, 'SCORING_UPDATE_IN_PROGRESS');
  assert.match(JSON.stringify(view), /Scoring update in progress/);
  assert.match(JSON.stringify(view), /"initial_value":"-10"/);
  assert.equal(s.writes(), 0);
  s.complete();
  const reviewed = await s.capture.review(
    s.context as never,
    s.get()._id,
    s.get().version,
    s.f.state(values),
  );
  assert.equal(s.get().errorCode, undefined);
  assert.deepEqual(s.get().values, values);
  assert.doesNotMatch(JSON.stringify(reviewed), /Scoring update in progress/);
});

test('a resumed Save cannot bypass fresh policy review after a scoring fence failure', async () => {
  const s = await fixture();
  s.complete();
  s.queue();
  await assert.rejects(
    s.capture.process(s.context as never, s.get()._id, 'operation', {
      users: {
        info: async () => ({
          ok: true,
          user: { id: s.get().actorUserId, team_id: s.get().teamId, deleted: false },
        }),
      },
    } as never),
    /REVIEW_SCORING_POLICY_REQUIRED/,
  );
  assert.equal(s.writes(), 0);
  assert.equal(s.get().status, 'editing');
  assert.equal(s.get().errorCode, 'REVIEW_SCORING_POLICY_REQUIRED');
  assert.deepEqual(s.get().values, s.f.values);
});
