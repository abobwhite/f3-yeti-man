import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import {
  createAdminSettingsProvider,
  provisionAdminSettingsIndexes,
} from '../../../src/modules/workspace-foundation/admin-settings.ts';
import { initialWizard } from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import { createWizardRepository } from '../../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import { createWizardService } from '../../../src/modules/workspace-foundation/configuration-wizard/service.ts';
import { createHomePublication } from '../../../src/modules/workspace-foundation/home-publication.ts';
import { createHomeResults } from '../../../src/modules/workspace-foundation/home-results.ts';
import { provisionScoringProposalIndexes } from '../../../src/modules/workspace-foundation/scoring-policies.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

const newSeason = () => ({
  id: randomUUID(),
  selector: 'winter',
  label: 'Winter',
  startDate: '2026-11-01',
  endDate: '2026-12-31',
  version: 0,
  locked: false,
});

async function settingsFixture(configured = true) {
  const s = await manualDatabase(configured);
  await provisionAdminSettingsIndexes(s.db);
  await provisionScoringProposalIndexes(s.db);
  const admins = createAdminSettingsProvider(s.db, s.contexts);
  const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons, admins);
  return { ...s, admins, backend };
}

test('concurrent Home results retain the newest action and dismissal cannot revive an old result', async () => {
  const s = await manualDatabase();
  try {
    const results = createHomeResults(s.db);
    const first = new Date('2026-11-23T12:00:00Z');
    await results.record(
      s.context,
      { id: 'baseline', message: 'Region saved.', status: 'success' },
      first,
    );
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        results.record(
          s.context,
          { id: `action-${i + 1}`, message: `Action ${i + 1} saved.`, status: 'success' },
          new Date(first.getTime() + i + 1),
        ),
      ),
    );
    assert.equal((await results.read(s.context))?.id, 'action-30');
    assert.equal(await results.read(s.other), undefined);
    await results.dismiss(s.context, 'action-29');
    assert.equal((await results.read(s.context))?.id, 'action-30');
    await results.dismiss(s.context, 'action-30');
    assert.equal(await results.read(s.context), undefined);
    await results.record(
      s.context,
      { id: 'action-30', message: 'Repeated delivery.', status: 'success' },
      new Date(first.getTime() + 30),
    );
    await results.record(
      s.context,
      { id: 'old-worker', message: 'Old failure.', status: 'failure' },
      new Date(first.getTime() + 5),
    );
    assert.equal(await results.read(s.context), undefined);
    await results.record(
      s.context,
      { id: 'new-action', message: 'Integrations failed.', status: 'failure' },
      new Date(first.getTime() + 31),
    );
    assert.equal((await results.read(s.context))?.id, 'new-action');
  } finally {
    await s.harness.close();
  }
});

test('standalone integration Save changes only integrations, rejects stale writers and preserves season/admin history', async () => {
  const s = await settingsFixture();
  try {
    const snapshot = await s.backend.load(s.context);
    assert.ok(snapshot.configuration);
    const original = snapshot.configuration;
    const seasonsBefore = await s.db.collection('seasons').find({}).toArray();
    const adminsBefore = await s.admins.load(s.context);
    const proposal = {
      group: 'integrations' as const,
      configuration: {
        ...original,
        regionName: 'Stale region name',
        timezone: 'America/Chicago',
        aos: [],
        scoringBands: [{ minF: -40, maxF: 120, points: 99 }],
        automaticBackblastRepliesEnabled: true,
        trustedF3BotUserId: 'UBOT',
      },
      seasons: [],
      expectedRevision: original.revision,
      expectedSeasons: [],
    };
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.backend.save(s.context, proposal, session),
    );
    const current = await s.configuration.rawConfiguration(s.context);
    assert.ok(current);
    assert.equal(current.automaticBackblastRepliesEnabled, true);
    assert.equal(current.trustedF3BotUserId, 'UBOT');
    assert.equal(current.timezone, original.timezone);
    assert.equal(current.regionName, original.regionName);
    assert.deepEqual(current.aos, original.aos);
    assert.deepEqual(current.scoringBands, original.scoringBands);
    assert.deepEqual(await s.db.collection('seasons').find({}).toArray(), seasonsBefore);
    assert.deepEqual(await s.admins.load(s.context), adminsBefore);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.backend.save(s.context, proposal, session),
      ),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.revision,
      original.revision + 1,
    );
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});

test('initial administrator designations share setup rollback and ordinary local members receive explicit access', async () => {
  const s = await settingsFixture(false);
  try {
    const season = newSeason();
    const selected = await s.backend.prepareAdmins!(s.context, ['UADMIN', 'UOTHER'], s.slack);
    const proposal = {
      configuration: s.config,
      seasons: [season],
      expectedRevision: 0,
      expectedSeasons: [],
      admins: { adminUserIds: selected, expectedRevision: 0 },
    };
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.backend.save(
          s.context,
          {
            ...proposal,
            seasons: [season, { ...season, id: randomUUID(), selector: 'overlap' }],
          },
          session,
        ),
      ),
      /SEASON_OVERLAP/,
    );
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 0);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 0);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 0);
    assert.deepEqual((await s.admins.load(s.context)).adminUserIds, ['UADMIN']);
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.backend.save(s.context, proposal, session),
    );
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    assert.deepEqual((await s.admins.load(s.other)).adminUserIds, ['UADMIN', 'UOTHER']);
    await s.contexts.requireAdmin(s.other);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('revocation between initial administrator validation and commit cannot partially save setup or restore designation', async () => {
  const s = await settingsFixture(false);
  try {
    const selected = await s.backend.prepareAdmins!(s.context, ['UADMIN', 'UOTHER'], s.slack);
    const proposal = {
      configuration: s.config,
      seasons: [newSeason()],
      expectedRevision: 0,
      expectedSeasons: [],
      admins: { adminUserIds: selected, expectedRevision: 0 },
    };
    await s.admins.save(s.context, (await s.admins.open(s.context))._id, ['UOTHER'], s.slack);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.backend.save(s.context, proposal, session),
      ),
      /NOT_FOUND_OR_FORBIDDEN/,
    );
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 0);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 0);
    assert.deepEqual((await s.admins.load(s.other)).adminUserIds, ['UOTHER']);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('a resumed pre-administrators setup draft must review administrators before final enqueue', async () => {
  const s = await settingsFixture(false);
  try {
    const drafts = createWizardRepository(s.db);
    const wizard = createWizardService({
      drafts,
      contexts: s.contexts,
      backend: s.backend,
      suggested: s.configuration.getSuggestedSetup,
      directory: s.directory,
      enqueue: s.operations.enqueue,
    });
    const initial = initialWizard(
      {
        configuration: s.config,
        seasons: [{ ...newSeason(), version: 1 }],
        scoringReadOnly: false,
      },
      s.config,
    );
    let d = await drafts.create(
      s.context,
      { ...initial, expectedRevision: 0, expectedSeasons: [], route: { step: 'review', page: 0 } },
      new Date(Date.now() + 3600000),
    );
    d = await drafts.replace(s.context, d, { ...d, viewId: 'VLEGACY' });
    assert.equal(d.admins, undefined);
    const next = await wizard.queue(s.context, d._id, d.version, 'VLEGACY');
    assert.equal(next.status, 'editing');
    assert.equal(next.route.step, 'administrators');
    assert.deepEqual(next.admins?.adminUserIds, ['UADMIN']);
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'configuration-save' }),
      0,
    );
  } finally {
    await s.harness.close();
  }
});

test('initial setup can transfer the final designation to an ordinary local member atomically', async () => {
  const s = await settingsFixture(false);
  try {
    const selected = await s.backend.prepareAdmins!(s.context, ['UOTHER'], s.slack);
    const proposal = {
      configuration: s.config,
      seasons: [newSeason()],
      expectedRevision: 0,
      expectedSeasons: [],
      admins: { adminUserIds: selected, expectedRevision: 0 },
    };
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.backend.save(s.context, proposal, session),
    );
    await assert.rejects(s.contexts.requireAdmin(s.context), /NOT_FOUND_OR_FORBIDDEN/);
    await s.contexts.requireAdmin(s.other);
    assert.deepEqual((await s.admins.load(s.other)).adminUserIds, ['UOTHER']);
    assert.equal((await s.configuration.getSetupStatus(s.other)).ready, true);
    assert.equal(await s.db.collection('adminSettingsAudit').countDocuments({}), 1);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}
const homeView = (text: string) => ({
  type: 'home' as const,
  blocks: [{ type: 'section', text: { type: 'plain_text', text } }],
});

test('Home publication serializes same-actor sends, retries render current results, and actors and tenants publish independently', async () => {
  const s = await manualDatabase();
  const sending = gate();
  const releaseSend = gate();
  let first: Promise<boolean> | undefined;
  try {
    const results = createHomeResults(s.db);
    const publication = createHomePublication(s.db);
    const otherWorker = createHomePublication(s.db);
    const timestamp = new Date('2026-11-23T12:00:00Z');
    await results.record(
      s.context,
      { id: 'older', message: 'Region saved.', status: 'success' },
      timestamp,
    );
    const delivered: string[] = [];
    let actorSends = 0;
    first = publication.publish(
      s.context,
      async () => homeView((await results.read(s.context))!.id),
      async (view) => {
        actorSends++;
        assert.equal(actorSends, 1);
        delivered.push(JSON.stringify(view));
        sending.release();
        await releaseSend.promise;
        actorSends--;
      },
    );
    await sending.promise;
    await results.record(
      s.context,
      { id: 'newest', message: 'Integrations saved.', status: 'success' },
      new Date(timestamp.getTime() + 1),
    );
    await otherWorker.page(s.context, 2);
    let staleRenderCalled = false;
    assert.equal(
      await otherWorker.publish(
        s.context,
        async () => {
          staleRenderCalled = true;
          return homeView('stale');
        },
        async () => assert.fail('Contended publisher must not send'),
      ),
      false,
    );
    assert.equal(staleRenderCalled, false);
    assert.equal(
      await otherWorker.publish(
        s.other,
        async () => homeView('other actor'),
        async () => {},
      ),
      true,
    );
    await s.db.collection('installations').insertOne({
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    });
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    assert.equal(
      await otherWorker.publish(
        foreign,
        async () => homeView('other tenant'),
        async () => {},
      ),
      true,
    );
    releaseSend.release();
    assert.equal(await first, true);
    assert.equal(
      await otherWorker.publish(
        s.context,
        async (page) => {
          assert.equal(page, 2);
          return homeView((await results.read(s.context))!.id);
        },
        async (view) => {
          assert.equal(actorSends, 0);
          delivered.push(JSON.stringify(view));
        },
      ),
      true,
    );
    assert.equal(delivered.length, 2);
    assert.match(delivered[0], /older/);
    assert.match(delivered[1], /newest/);
    assert.doesNotMatch(delivered[1], /stale/);
  } finally {
    releaseSend.release();
    await first;
    await s.harness.close();
  }
});

test('expired Home render leases recover after restart and stale renderers cannot send or release a replacement lease', async () => {
  const s = await manualDatabase();
  const rendering = gate();
  const releaseRender = gate();
  const replacementSending = gate();
  const releaseReplacementSend = gate();
  let interrupted: Promise<boolean> | undefined;
  let replacement: Promise<boolean> | undefined;
  try {
    let clock = new Date('2026-11-23T12:00:00Z');
    const firstProcess = createHomePublication(s.db, () => clock);
    const delivered: string[] = [];
    interrupted = firstProcess.publish(
      s.context,
      async () => {
        rendering.release();
        await releaseRender.promise;
        return homeView('stale renderer');
      },
      async (view) => {
        delivered.push(JSON.stringify(view));
      },
    );
    await rendering.promise;
    clock = new Date(clock.getTime() + 60_001);
    const restartedProcess = createHomePublication(s.db, () => clock);
    replacement = restartedProcess.publish(
      s.context,
      async () => homeView('latest after restart'),
      async (view) => {
        delivered.push(JSON.stringify(view));
        replacementSending.release();
        await releaseReplacementSend.promise;
      },
    );
    await replacementSending.promise;
    releaseRender.release();
    assert.equal(await interrupted, false);
    assert.equal(
      await restartedProcess.publish(
        s.context,
        async () => homeView('must remain blocked'),
        async () => assert.fail('Stale release must not clear the replacement lease'),
      ),
      false,
    );
    releaseReplacementSend.release();
    assert.equal(await replacement, true);
    assert.deepEqual(
      delivered.map((v) => JSON.parse(v).blocks[0].text.text),
      ['latest after restart'],
    );
    assert.equal(
      await restartedProcess.publish(
        s.context,
        async () => homeView('later refresh'),
        async (view) => {
          delivered.push(JSON.stringify(view));
        },
      ),
      true,
    );
    assert.equal(delivered.length, 2);
  } finally {
    releaseRender.release();
    releaseReplacementSend.release();
    await interrupted;
    await replacement;
    await s.harness.close();
  }
});

test('failed standalone Save reopens the same group draft and explicit refresh preserves inputs before retry', async () => {
  const s = await settingsFixture();
  try {
    const drafts = createWizardRepository(s.db);
    const wizard = createWizardService({
      drafts,
      contexts: s.contexts,
      backend: s.backend,
      suggested: s.configuration.getSuggestedSetup,
      directory: s.directory,
      enqueue: s.operations.enqueue,
    });
    let draft = await wizard.attach(
      s.context,
      (await wizard.open(s.context, 'integrations'))._id,
      'VFAILED',
    );
    draft = await wizard.change(s.context, draft._id, draft.version, {}, 'toggle_replies');
    draft = await wizard.change(
      s.context,
      draft._id,
      draft.version,
      { source_user: { value: { selected_user: 'UBOT' } } },
      'next',
    );
    draft = await wizard.queue(s.context, draft._id, draft.version, 'VFAILED');
    assert.ok(draft.operationKey);
    await s.contexts.withAdminCommit(s.context, (session) =>
      s.configuration.persistConfiguration(
        s.context,
        { ...s.config, trustedF3BotUserId: 'UBOT' },
        1,
        session,
      ),
    );
    const failed = await wizard.commit(s.context, draft._id, draft.operationKey, s.slack);
    assert.equal(failed.status, 'editing');
    assert.ok(failed.error);
    const unrelated = await wizard.open(s.context, 'region');
    assert.notEqual(unrelated._id, failed._id);
    let reopened = await wizard.open(s.context, 'integrations');
    assert.equal(reopened._id, failed._id);
    assert.equal(reopened.error, failed.error);
    assert.equal(reopened.content.replies, true);
    assert.equal(reopened.content.sourceUserId, 'UBOT');
    assert.equal(reopened.expectedRevision, 1);
    reopened = await wizard.attach(s.context, reopened._id, 'VREOPEN');
    const refreshed = await wizard.change(
      s.context,
      reopened._id,
      reopened.version,
      {},
      'refresh_settings',
    );
    assert.equal(refreshed.expectedRevision, 2);
    assert.equal(refreshed.content.replies, true);
    assert.equal(refreshed.content.sourceUserId, 'UBOT');
    assert.match(refreshed.error ?? '', /Current saved values/);
    assert.match(refreshed.error ?? '', /proposed inputs are retained/);
    const queued = await wizard.queue(s.context, refreshed._id, refreshed.version, 'VREOPEN');
    assert.ok(queued.operationKey);
    assert.notEqual(queued.operationKey, draft.operationKey);
    assert.equal(
      (await wizard.commit(s.context, queued._id, queued.operationKey, s.slack)).status,
      'saved',
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.automaticBackblastRepliesEnabled,
      true,
    );
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 3);
  } finally {
    await s.harness.close();
  }
});

test('legacy admin hydration with an incomplete existing configuration happens before the queue transaction', async () => {
  const s = await settingsFixture(false);
  try {
    await s.configuration.confirmInitialSetup(s.context, s.config, s.slack);
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, false);
    const drafts = createWizardRepository(s.db);
    let inQueueTransaction = false;
    const wizard = createWizardService({
      drafts,
      contexts: {
        ...s.contexts,
        withAdminCommit: async (context, action) =>
          s.contexts.withAdminCommit(context, async (session) => {
            inQueueTransaction = true;
            try {
              return await action(session);
            } finally {
              inQueueTransaction = false;
            }
          }),
      },
      backend: {
        ...s.backend,
        async load(context) {
          assert.equal(
            inQueueTransaction,
            false,
            'Hydration must not start a nested admin transaction behind queue write fences',
          );
          return s.backend.load(context);
        },
      },
      suggested: s.configuration.getSuggestedSetup,
      directory: s.directory,
      enqueue: s.operations.enqueue,
    });
    const initial = initialWizard(
      {
        configuration: s.config,
        seasons: [{ ...newSeason(), version: 1 }],
        scoringReadOnly: false,
      },
      s.config,
    );
    let legacy = await drafts.create(
      s.context,
      { ...initial, expectedSeasons: [], route: { step: 'review', page: 0 } },
      new Date(Date.now() + 3600000),
    );
    legacy = await drafts.replace(s.context, legacy, { ...legacy, viewId: 'VINCOMPLETE' });
    assert.equal(legacy.admins, undefined);
    const next = await wizard.queue(s.context, legacy._id, legacy.version, 'VINCOMPLETE');
    assert.equal(next.status, 'editing');
    assert.equal(next.route.step, 'administrators');
    assert.deepEqual(next.admins?.adminUserIds, ['UADMIN']);
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'configuration-save' }),
      0,
    );
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 0);
  } finally {
    await s.harness.close();
  }
});
