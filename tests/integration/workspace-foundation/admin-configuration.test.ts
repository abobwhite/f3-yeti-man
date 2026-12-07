import assert from 'node:assert/strict';
import test from 'node:test';

function present<T>(value: T | undefined | null): T {
  assert.ok(value !== undefined && value !== null);
  return value;
}

import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import type { SettingsGroup } from '../../../src/modules/workspace-foundation/configuration-wizard/types.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('wizard confirmation commits configuration and all seasons together; stale or invalid proposals leave no partial settings', async () => {
  const s = await manualDatabase(false);
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const base = await admin.load(s.context);
    const season = {
      id: crypto.randomUUID(),
      selector: 'internal-season',
      label: 'Winter',
      startDate: '2026-11-01',
      endDate: '2026-12-31',
      version: 0,
      locked: false,
    };
    const proposal = {
      configuration: s.config,
      seasons: [season],
      expectedRevision: 0,
      expectedSeasons: [],
    };
    const prepared = await admin.prepare(s.context, proposal.configuration, s.slack);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(
          s.context,
          {
            ...proposal,
            configuration: prepared,
            seasons: [season, { ...season, id: crypto.randomUUID(), selector: 'other' }],
          },
          session,
        ),
      ),
      /SEASON_OVERLAP/,
    );
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 0);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 0);
    assert.equal(base.scoringReadOnly, false);
    await s.contexts.withAdminCommit(s.context, (session) =>
      admin.save(s.context, proposal, session),
    );
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    const saved = await admin.load(s.context);
    assert.equal(saved.seasons[0].id, season.id);
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) => admin.save(s.context, proposal, session)),
      /INITIAL_SETUP_ALREADY_CONFIRMED/,
    );
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(s.context, { ...proposal, group: 'region' }, session),
      ),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 1);
    const updated = {
      ...proposal,
      group: 'region' as const,
      configuration: { ...s.config, regionName: 'Updated region' },
      expectedRevision: 1,
      expectedSeasons: saved.seasons.map(({ id, version }) => ({ id, version })),
    };
    s.directory.set(updated.configuration); // Simulate the authoritative upstream rename.
    await s.contexts.withAdminCommit(s.context, (session) =>
      admin.save(s.context, updated, session),
    );
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 2);
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 1);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
    await assert.rejects(admin.prepare(s.other, s.config, s.slack), /NOT_FOUND_OR_FORBIDDEN/);
  } finally {
    await s.harness.close();
  }
});

test('ongoing configuration preserves referenced AOs, protects scored policies, retained dates and locked seasons', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'History',
      },
      0,
      1,
      'history',
    );
    const snapshot = await admin.load(s.context);
    assert.equal(snapshot.scoringReadOnly, true);
    const proposal = {
      group: 'seasons' as SettingsGroup,
      configuration: s.config,
      seasons: snapshot.seasons,
      expectedRevision: 1,
      expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
    };
    const save = (p: typeof proposal) =>
      s.contexts.withAdminCommit(s.context, (session) => admin.save(s.context, p, session));
    await assert.rejects(
      save({
        ...proposal,
        seasons: [{ ...snapshot.seasons[0], scoringBands: [{ minF: -40, maxF: 120, points: 10 }] }],
      }),
      /SCORING_PREVIEW_REQUIRED/,
    );
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) =>
        s.configuration.persistConfiguration(
          s.context,
          { ...s.config, scoringBands: [{ minF: -40, maxF: 120, points: 10 }] },
          1,
          session,
        ),
      ),
      /SCORING_HISTORY_READ_ONLY/,
    );
    await assert.rejects(save({ ...proposal, seasons: [] }), /SEASON_REQUIRED/);
    await assert.rejects(
      save({ ...proposal, seasons: [{ ...proposal.seasons[0], endDate: '2026-11-01' }] }),
      /SEASON_RETAINED_ENTRIES/,
    );
    const nextAO = {
      ...s.config.aos[0],
      aoId: crypto.randomUUID(),
      channelId: 'CSECOND',
      name: 'Second AO',
      f3NationAoId: 22,
    };
    s.directory.set({ ...s.config, aos: [nextAO] });
    await save({ ...proposal, group: 'aos', configuration: { ...s.config, aos: [nextAO] } });
    const config = await s.configuration.rawConfiguration(s.context);
    assert.equal(config?.aos.find((a) => a.aoId === s.aoId)?.active, false);
    assert.equal(
      (
        await s.entries.getEntry(
          s.context,
          present(await s.entries.getSaveReceipt(s.context, 'history')).entryId,
        )
      ).workoutReference.aoId,
      s.aoId,
    );
    const season = await s.seasons.getSeason(s.context, 'test');
    assert.ok(season);
    await s.seasons.setSeasonLock(s.context, season.seasonId, true, season.version, 'lock', 'Test');
    await assert.rejects(
      save({ ...proposal, configuration: { ...s.config, aos: [nextAO] }, expectedRevision: 2 }),
      /SEASON_CATALOG_CONFLICT/,
    );
    const locked = await admin.load(s.context);
    await assert.rejects(
      save({
        ...proposal,
        configuration: { ...s.config, aos: [nextAO] },
        expectedRevision: 2,
        expectedSeasons: locked.seasons.map(({ id, version }) => ({ id, version })),
        seasons: [{ ...locked.seasons[0], label: 'Changed' }],
      }),
      /SEASON_LOCKED/,
    );
  } finally {
    await s.harness.close();
  }
});

test('existing AO identity survives channel renaming, and historical destinations cannot be silently remapped', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const original = s.slack.conversations.info;
    s.slack.conversations.info = async (args) => {
      const r = await original(args);
      return { ...r, channel: { ...r.channel, name: 'renamed-channel' } };
    };
    s.slack.conversations.members = async () => ({ ok: true, members: ['UOTHER'] });
    await assert.doesNotReject(admin.prepare(s.context, s.config, s.slack));
    s.slack.conversations.members = async () => ({ ok: true, members: ['UADMIN'] });
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'History',
      },
      0,
      1,
      'history',
    );
    const state = await admin.load(s.context);
    const proposal = {
      group: 'aos' as const,
      configuration: {
        ...s.config,
        aos: s.config.aos.map((a, i) => (i ? a : { ...a, channelId: 'CUNVALIDATED' })),
      },
      seasons: state.seasons,
      expectedRevision: 1,
      expectedSeasons: state.seasons.map(({ id, version }) => ({ id, version })),
    };
    await assert.rejects(
      s.contexts.withAdminCommit(s.context, (session) => admin.save(s.context, proposal, session)),
      /AO_CHANNEL_HISTORY_READ_ONLY/,
    );
    assert.equal(
      (await s.configuration.rawConfiguration(s.context))?.aos[0].channelId,
      s.config.aos[0].channelId,
    );
  } finally {
    await s.harness.close();
  }
});

import { createWizardRepository } from '../../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import { createWizardService } from '../../../src/modules/workspace-foundation/configuration-wizard/service.ts';

test('durable wizard drafts bind tenant/actor/generation and final queue rolls back with failed enqueue', async () => {
  const s = await manualDatabase();
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons),
      drafts = createWizardRepository(s.db);
    const make = (enqueue = s.operations.enqueue) =>
      createWizardService({
        drafts,
        contexts: s.contexts,
        backend,
        suggested: s.configuration.getSuggestedSetup,
        directory: s.directory,
        enqueue,
      });
    const wizard = make();
    await assert.rejects(wizard.open(s.context), /INITIAL_SETUP_ALREADY_CONFIRMED/);
    let d = await wizard.open(s.context, 'region');
    d = await wizard.attach(s.context, d._id, 'VONE');
    await assert.rejects(wizard.get(s.other, d._id), /NOT_FOUND_OR_FORBIDDEN/);
    const foreignInstallation = {
      _id: 'TTWO',
      teamId: 'TTWO',
      appId: 'AAPP',
      installerUserId: 'UADMIN',
      active: true,
      botToken: {},
    };
    await s.db.collection('installations').insertOne(foreignInstallation);
    const foreign = await s.contexts.resolveWorkspaceContext({
      teamId: 'TTWO',
      actorUserId: 'UADMIN',
      appId: 'AAPP',
    });
    await assert.rejects(wizard.get(foreign, d._id), /DRAFT_NOT_FOUND_OR_FORBIDDEN/);
    const initialVersion = d.version;
    d = await wizard.change(
      s.context,
      d._id,
      d.version,
      { region_name: { value: { value: 'Updated region' } } },
      'next',
    );
    await wizard.cancel(s.context, d._id, initialVersion, 'VONE');
    assert.equal((await wizard.get(s.context, d._id)).status, 'editing');
    while (d.route.step !== 'review')
      d = await wizard.change(s.context, d._id, d.version, {}, 'next');
    await assert.rejects(
      make(async () => {
        throw new Error('QUEUE_UNAVAILABLE');
      }).queue(s.context, d._id, d.version, 'VONE'),
      /QUEUE_UNAVAILABLE/,
    );
    assert.equal((await wizard.get(s.context, d._id)).status, 'editing');
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'configuration-save' }),
      0,
    );
    d = await wizard.queue(s.context, d._id, d.version, 'VONE');
    assert.equal(
      (
        await drafts.forOperation({
          teamId: d.teamId,
          regionId: d.regionId,
          payloadRef: d._id,
          operationKey: present(d.operationKey),
        })
      ).actorUserId,
      'UADMIN',
    );
    await assert.rejects(
      drafts.forOperation({
        teamId: 'TTWO',
        regionId: foreign.regionId,
        payloadRef: d._id,
        operationKey: present(d.operationKey),
      }),
      /DRAFT_NOT_FOUND_OR_FORBIDDEN/,
    );
    const saved = await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal(saved.status, 'saved');
    assert.equal((await s.configuration.rawConfiguration(s.context))?.regionName, 'Region');
    await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
    await wizard.cancel(s.context, d._id, saved.version, 'VONE');
    assert.equal((await wizard.get(s.context, d._id)).status, 'saved');
    const cancelled = await wizard.attach(
      s.context,
      (await wizard.open(s.context, 'region'))._id,
      'VTWO',
    );
    await wizard.cancel(s.context, cancelled._id, cancelled.version, 'VTWO');
    assert.equal((await wizard.get(s.context, cancelled._id)).status, 'cancelled');
    await s.db
      .collection('configurationDrafts')
      .updateOne({ _id: cancelled._id }, { $set: { version: 'bad' } });
    await assert.rejects(
      wizard.get(s.context, cancelled._id),
      (e) => e instanceof Error && e.name === 'ZodError',
    );
    await assert.rejects(wizard.get(foreign, cancelled._id), /DRAFT_NOT_FOUND_OR_FORBIDDEN/);
  } finally {
    await s.harness.close();
  }
});
test('a first entry arriving after season review prevents an excluding date change and preserves committed facts', async () => {
  const s = await manualDatabase();
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons),
      drafts = createWizardRepository(s.db),
      wizard = createWizardService({
        drafts,
        contexts: s.contexts,
        backend,
        suggested: s.configuration.getSuggestedSetup,
        directory: s.directory,
        enqueue: s.operations.enqueue,
      });
    let d = await wizard.open(s.context, 'seasons', s.seasonId);
    d = await wizard.attach(s.context, d._id, 'VONE');
    d = await wizard.change(
      s.context,
      d._id,
      d.version,
      { season_start: { value: { selected_date: '2026-11-24' } } },
      'next',
    );
    assert.equal(d.route.step, 'review');
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'First entry',
      },
      0,
      1,
      'first-entry',
    );
    d = await wizard.queue(s.context, d._id, d.version, 'VONE');
    const result = await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal(result.status, 'editing');
    assert.match(present(result.error), /retained entries|recorded entries|entry|entries/i);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 1);
    assert.equal((await s.seasons.getSeason(s.context, 'test'))?.startDate, '2026-11-01');
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 1);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
    assert.equal((await s.db.collection('entries').findOne({ teamId: 'TONE' }))?.pointsPerPax, 2);
  } finally {
    await s.harness.close();
  }
});
test('unused seasons can be removed with an audit; removing seasons with history rolls back the entire review', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    let snapshot = await admin.load(s.context);
    const extra = {
      id: crypto.randomUUID(),
      selector: 'unused',
      label: 'Next',
      startDate: '2027-01-01',
      endDate: '2027-02-28',
      locked: false,
      version: 0,
    };
    const save = (seasons: typeof snapshot.seasons) =>
      s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(
          s.context,
          {
            group: 'seasons',
            configuration: s.config,
            seasons,
            expectedRevision: present(snapshot.configuration).revision,
            expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
          },
          session,
        ),
      );
    await save([...snapshot.seasons, extra]);
    snapshot = await admin.load(s.context);
    await save(snapshot.seasons.filter((x) => x.id !== extra.id));
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
    assert.equal(await s.db.collection('seasonAudit').countDocuments({ action: 'remove' }), 1);
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'History',
      },
      0,
      1,
      'history',
    );
    snapshot = await admin.load(s.context);
    await assert.rejects(save([{ ...extra, id: crypto.randomUUID() }]), /SEASON_HAS_HISTORY/);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 1);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('malformed stored configuration is rejected instead of being treated as a new region', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    await s.db
      .collection('regionConfigurations')
      .updateOne({ teamId: 'TONE' }, { $set: { revision: 'malformed' } });
    await assert.rejects(admin.load(s.context), (e) => e instanceof Error && e.name === 'ZodError');
    assert.equal(await s.db.collection('scoringPolicies').countDocuments({}), 1);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 1);
  } finally {
    await s.harness.close();
  }
});

test('terminal save jobs recover through Home with a new generation and operation key, without duplicating committed settings', async () => {
  const s = await manualDatabase();
  try {
    const drafts = createWizardRepository(s.db);
    const wizard = createWizardService({
      drafts,
      contexts: s.contexts,
      backend: createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons),
      suggested: s.configuration.getSuggestedSetup,
      directory: s.directory,
      enqueue: s.operations.enqueue,
    });
    let d = await wizard.attach(
      s.context,
      (await wizard.open(s.context, 'integrations'))._id,
      'VOLD',
    );
    while (d.route.step !== 'review')
      d = await wizard.change(s.context, d._id, d.version, {}, 'next');
    d = await wizard.queue(s.context, d._id, d.version, 'VOLD');
    const oldKey = present(d.operationKey);
    await s.db
      .collection('operationalJobs')
      .updateOne({ operationKey: oldKey }, { $set: { status: 'uncertain' } });
    const recovered = present(await wizard.latest(s.context));
    assert.equal(recovered.status, 'editing');
    assert.match(present(recovered.error), /draft was kept/);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 1);
    d = await wizard.attach(s.context, recovered._id, 'VNEW');
    await assert.rejects(
      wizard.change(s.context, d._id, recovered.version, {}, 'back'),
      /DRAFT_VERSION_CONFLICT/,
    );
    await wizard.cancel(s.context, d._id, recovered.version, 'VOLD');
    assert.equal((await wizard.get(s.context, d._id)).status, 'editing');
    d = await wizard.queue(s.context, d._id, d.version, 'VNEW');
    assert.notEqual(d.operationKey, oldKey);
    await assert.rejects(
      wizard.commit(s.context, d._id, oldKey, s.slack),
      /STALE_CONFIGURATION_OPERATION/,
    );
    await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    await s.db
      .collection('operationalJobs')
      .updateOne({ operationKey: d.operationKey }, { $set: { status: 'failed' } });
    assert.equal((await wizard.latest(s.context))?.status, 'saved');
    await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 2);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
    assert.equal(
      await s.db.collection('operationalJobs').countDocuments({ type: 'configuration-save' }),
      2,
    );
  } finally {
    await s.harness.close();
  }
});

test('initial setup keeps its proposal and names every channel needing an invite, then saves any public channel names', async () => {
  const s = await manualDatabase(false);
  try {
    const backend = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const drafts = createWizardRepository(s.db);
    const wizard = createWizardService({
      drafts,
      contexts: s.contexts,
      backend,
      suggested: s.configuration.getSuggestedSetup,
      directory: s.directory,
      enqueue: s.operations.enqueue,
    });
    let d = await wizard.attach(s.context, (await wizard.open(s.context))._id, 'VSETUP');
    d = await drafts.replace(s.context, d, {
      ...d,
      route: { step: 'review', page: 0 },
      content: {
        ...d.content,
        regionName: s.config.regionName,
        f3NationRegionId: s.config.f3NationRegionId,
        replies: false,
        aos: s.config.aos.map((a) => ({
          id: a.aoId,
          name: a.name,
          f3NationAoId: a.f3NationAoId,
          channelId: a.channelId,
          active: true,
          persisted: false,
          workouts: Object.entries(a.schedule).flatMap(([day, times]) =>
            (times ?? []).map((time) => ({ id: crypto.randomUUID(), day, time })),
          ),
        })),
      },
    });
    const original = s.slack.conversations.info;
    let invited = false;
    s.slack.conversations.info = async (args) => {
      const r = await original(args);
      return {
        ...r,
        channel: {
          ...r.channel,
          name: args.channel === 'CAO' ? 'park' : 'school',
          is_member: invited,
        },
      };
    };
    d = await wizard.queue(s.context, d._id, d.version, 'VSETUP');
    d = await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal(d.status, 'editing');
    assert.match(present(d.error), /#park \(CAO\)/);
    assert.match(present(d.error), /#school \(COTHER\)/);
    assert.equal(await s.db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await s.db.collection('seasons').countDocuments({}), 0);
    invited = true;
    d = await wizard.queue(s.context, d._id, d.version, 'VSETUP');
    d = await wizard.commit(s.context, d._id, present(d.operationKey), s.slack);
    assert.equal(d.status, 'saved');
    assert.equal((await s.configuration.getSetupStatus(s.context)).ready, true);
    await s.db
      .collection('regionConfigurations')
      .updateOne({ teamId: 'TONE' }, { $set: { channelWarnings: ['Old naming-prefix warning'] } });
    assert.deepEqual((await s.configuration.getSetupStatus(s.context)).warnings, []);
  } finally {
    await s.harness.close();
  }
});
