import assert from 'node:assert/strict';
import test from 'node:test';
import { createAdminConfiguration } from '../../../src/modules/entry-ledger/admin-configuration.ts';
import type { SetupInput } from '../../../src/modules/workspace-foundation/configuration.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

test('independent AO schedules prefill exact minutes; reconfiguration preserves saved references and rejects stale editors', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    async function save(configuration: SetupInput, expectedRevision: number) {
      const snapshot = await admin.load(s.context);
      const prepared = await admin.prepare(s.context, configuration, s.slack);
      await s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(
          s.context,
          {
            group: 'aos',
            configuration: prepared,
            expectedRevision,
            expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
            seasons: snapshot.seasons,
          },
          session,
        ),
      );
    }
    const configuration = {
      ...s.config,
      aos: s.config.aos.map((ao, i) => ({
        ...ao,
        schedule: i === 0 ? { mon: ['05:31'], wed: ['05:31', '06:42'] } : { tue: ['23:59'] },
      })),
    };
    s.directory.set(configuration);
    await save(configuration, 1);
    const first = await s.capture.open(s.context, 'CAO', s.slack);
    assert.equal(first.draft.values.localStartTime, '05:31');
    assert.equal(first.draft.timeOrigin, 'schedule');
    const other = await s.capture.open(s.context, 'COTHER', s.slack);
    assert.equal(other.draft.values.localStartTime, '');
    assert.equal(other.draft.timeOrigin, 'required');
    await s.entries.saveEntry(
      s.context,
      {
        reference: { ...s.values, localStartTime: '05:31', offset: '+00:00', timezone: 'UTC' },
        temperatureF: 20,
        reason: 'Independent AO schedule',
      },
      0,
      2,
      'ao-history',
    );
    const receipt = await s.entries.getSaveReceipt(s.context, 'ao-history');
    assert.ok(receipt);
    const before = await s.entries.getEntry(s.context, receipt.entryId);
    const updated = {
      ...configuration,
      aos: configuration.aos.map((ao, i) =>
        i === 0 ? { ...ao, name: 'Renamed AO', schedule: { mon: ['07:17', '08:43'] } } : ao,
      ),
    };
    s.directory.set(updated);
    await save(updated, 2);
    const ambiguous = await s.capture.open(s.context, 'CAO', s.slack);
    assert.equal(ambiguous.draft.values.localStartTime, '');
    assert.equal(ambiguous.draft.timeOrigin, 'required');
    assert.deepEqual(
      (await s.entries.getEntry(s.context, receipt.entryId)).workoutReference,
      before.workoutReference,
    );
    await assert.rejects(save(updated, 2), /CONFIGURATION_REVISION_CONFLICT/);
    await assert.rejects(
      s.capture.change(s.context, first.draft._id, first.draft.version, {}, 'date'),
      /CONFIGURATION_REVISION_CONFLICT/,
    );
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 3);
  } finally {
    await s.harness.close();
  }
});

test('deactivation retains AO identity and its channel reservation; last active AO and duplicate schedules cannot commit', async () => {
  const s = await manualDatabase();
  try {
    const admin = createAdminConfiguration(s.db, s.contexts, s.configuration, s.seasons);
    const snapshot = await admin.load(s.context);
    const save = (configuration: SetupInput, revision: number) =>
      s.contexts.withAdminCommit(s.context, (session) =>
        admin.save(
          s.context,
          {
            group: 'aos',
            configuration,
            expectedRevision: revision,
            expectedSeasons: snapshot.seasons.map(({ id, version }) => ({ id, version })),
            seasons: snapshot.seasons,
          },
          session,
        ),
      );
    s.directory.set({ ...s.config, aos: [s.config.aos[1]] });
    await save({ ...s.config, aos: [s.config.aos[1]] }, 1);
    const current = await s.configuration.rawConfiguration(s.context);
    assert.ok(current);
    const inactive = current.aos.find((ao) => ao.aoId === s.aoId);
    assert.ok(inactive);
    assert.equal(inactive.active, false);
    assert.equal(inactive.channelId, 'CAO');
    await assert.rejects(s.capture.open(s.context, 'CAO', s.slack), /AO_NOT_ACTIVE/);
    const view = JSON.stringify((await s.capture.open(s.context, 'CGENERAL', s.slack)).view);
    assert.equal(view.includes(s.aoId), false);
    assert.equal(view.includes(s.otherAoId), true);
    await assert.rejects(save({ ...s.config, aos: [] }, 2));
    await assert.rejects(
      save({ ...s.config, aos: current.aos.map((a) => ({ ...a, active: false })) }, 2),
      /ACTIVE_AO_REQUIRED/,
    );
    await assert.rejects(
      save(
        { ...s.config, aos: [{ ...s.config.aos[1], schedule: { mon: ['05:31', '05:31'] } }] },
        2,
      ),
      /DUPLICATE_AO_SCHEDULE_SLOT/,
    );
    const reused = {
      ...s.config,
      aos: [{ ...s.config.aos[0], f3NationAoId: 22, aoId: crypto.randomUUID() }, s.config.aos[1]],
    };
    s.directory.set(reused);
    await assert.rejects(save(reused, 2), /DUPLICATE_AO_OR_CHANNEL/);
    assert.equal((await s.configuration.rawConfiguration(s.context))?.revision, 2);
    assert.equal(await s.db.collection('configurationRevisions').countDocuments({}), 2);
  } finally {
    await s.harness.close();
  }
});
