import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('seeded two-AO HTTP capture retains a fenced Modify, resumes scoring through Home and requires fresh review', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [
        { f3NationAoId: 20, channelId: 'CAO' },
        { f3NationAoId: 21, channelId: 'CRANDOM' },
      ],
    },
  });
  const db = s.harness.connection.db;
  const latest = (callback: string) =>
    [...s.views.values()].findLast(
      (v) =>
        v.callback_id === callback ||
        (callback === 'yeti_manual_submit' && v.callback_id === 'yeti_manual_review_submit'),
    );
  const field = (value: string) => ({ value: { value } });
  try {
    await eventually(
      async () =>
        (await db.collection('regionConfigurations').countDocuments({ teamId: 'TLOCAL' })) === 1,
    );
    const config = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.ok(config);
    assert.deepEqual(
      config.aos.map((a: { f3NationAoId: number }) => a.f3NationAoId),
      [20, 21],
    );
    assert.equal(
      config.aos.some((a: object) => 'name' in a || 'schedule' in a),
      false,
    );
    await s.command('UADMIN', 'CAO');
    await eventually(() => !!latest('yeti_manual_submit'));
    const initial = latest('yeti_manual_submit');
    assert.ok(initial);
    const values = {
      ao: { manual_field: { selected_option: { value: config.aos[0].aoId } } },
      date: {
        manual_field: {
          selected_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
        },
      },
      time_0: { manual_field: { selected_option: { value: '05:15' } } },
      temperature: field('20'),
      pax: { value: { selected_users: ['UPAX'] } },
      offset: field(''),
    };
    const save = await s.payload('view_submission', 'UADMIN', {
      view: { ...initial, state: { values } },
    });
    assert.deepEqual(await save.json(), { response_action: 'clear' });
    await eventually(() => s.messages.size === 1);
    const entry = await db.collection('entries').findOne({ teamId: 'TLOCAL' });
    assert.ok(entry);
    const summary = [...s.messages.values()][0];
    assert.match(summary.text, /2 points/);
    await s.payload('block_actions', 'UOTHER', {
      container: { type: 'message', channel_id: 'CAO', message_ts: summary.ts },
      channel: { id: 'CAO' },
      actions: [{ type: 'button', action_id: 'yeti_entry_modify', value: entry.entryId }],
    });
    await eventually(() => latest('yeti_manual_submit')?.id !== initial.id);
    const edit = latest('yeti_manual_submit');
    assert.ok(edit);
    let draftId = JSON.parse(String(edit.private_metadata)).id;
    let activeViewId = String(edit.id);
    const currentEditor = () => s.views.get(activeViewId);
    async function recoverFromReceipt() {
      await eventually(() =>
        [...s.privateMessages.values()].some((message) =>
          JSON.stringify(message.blocks).includes(draftId),
        ),
      );
      const previousViewId = activeViewId;
      await s.command('UOTHER', 'CRANDOM', `resume ${draftId}`);
      await eventually(() => latest('yeti_manual_submit')?.id !== previousViewId);
      const recovered = latest('yeti_manual_submit');
      assert.ok(recovered);
      activeViewId = String(recovered.id);
      draftId = JSON.parse(String(recovered.private_metadata)).id;
    }
    const proposed = { ...values, temperature: field('-10') };

    const season = await db.collection('seasons').findOne({ seasonId: entry.seasonId });
    assert.ok(season);
    async function submitPrivate(view: Record<string, unknown>, submitted: unknown) {
      const response = await s.payload('view_submission', 'UADMIN', {
        view: { ...view, state: { values: submitted } },
      });
      assert.equal(response.status, 200);
      const ack = await response.json();
      if (ack.response_action === 'update')
        s.views.set(String(view.id), { ...ack.view, id: view.id });
      return ack;
    }
    async function policyPreview(points: number) {
      const previous = latest('yeti_setup_submit')?.id;
      await s.payload('block_actions', 'UADMIN', {
        actions: [{ type: 'button', action_id: 'yeti_settings_season', value: entry.seasonId }],
      });
      await eventually(
        () => !!latest('yeti_setup_submit') && latest('yeti_setup_submit')?.id !== previous,
      );
      let editor = latest('yeti_setup_submit');
      assert.ok(editor);
      const viewId = String(editor.id);
      if (JSON.stringify(editor).includes('wizard_season_scoring'))
        await s.payload('block_actions', 'UADMIN', {
          view: { ...editor, state: { values: {} } },
          actions: [{ type: 'button', action_id: 'wizard_season_scoring' }],
        });
      await eventually(
        () =>
          /Temperature ranges/.test(JSON.stringify(s.views.get(viewId))) &&
          /Preview changes/.test(JSON.stringify(s.views.get(viewId))),
      );
      editor = s.views.get(viewId);
      assert.ok(editor);
      const draft = await db
        .collection('configurationDrafts')
        .findOne({ _id: JSON.parse(String(editor.private_metadata)).id });
      assert.ok(draft);
      const keep = draft.content.bands[0].id;
      for (const band of draft.content.bands.slice(1)) {
        const before = s.views.get(viewId);
        assert.ok(before);
        await s.payload('block_actions', 'UADMIN', {
          view: { ...before, state: { values: {} } },
          actions: [{ type: 'button', action_id: 'wizard_remove_band', value: band.id }],
        });
        const version = JSON.parse(String(before.private_metadata)).version;
        await eventually(
          () => JSON.parse(String(s.views.get(viewId)?.private_metadata)).version > version,
        );
      }
      editor = s.views.get(viewId);
      assert.ok(editor);
      const fields = {
        [`band:${keep}:minF`]: field('-40'),
        [`band:${keep}:maxF`]: field('120'),
        [`band:${keep}:points`]: field(String(points)),
      };
      const loading = await submitPrivate(editor, fields);
      assert.equal(loading.response_action, 'update');
      assert.match(JSON.stringify(loading.view), /Calculating the impact/);
      await eventually(() => s.views.get(viewId)?.callback_id === 'yeti_scoring_review');
      const preview = s.views.get(viewId);
      assert.ok(preview);
      assert.match(JSON.stringify(preview), new RegExp(`${season.label}`));
      assert.match(JSON.stringify(preview), /Reason \/ comment/);
      return { preview, viewId };
    }
    const { preview: review } = await policyPreview(4);
    const previewId = JSON.parse(String(review.private_metadata)).id;
    // Model an acknowledged pre-restart review followed by interrupted activation, before dispatch.
    await db
      .collection('scoringPreviews')
      .updateOne({ _id: previewId, actorUserId: 'UADMIN' }, { $set: { status: 'reviewed' } });
    const c = await createWorkspaceContextProvider(
      db,
      s.harness.connection.client,
      'ALOCAL',
    ).resolveWorkspaceContext({ teamId: 'TLOCAL', actorUserId: 'UADMIN', appId: 'ALOCAL' });
    // Model a process interruption between committed activation and dispatch; Home must recover it.
    const operation = await s.runtime.recalculations.start(
      c,
      previewId,
      'Seeded HTTP recovery',
      'seeded-http-activation',
    );
    const blocked = await s.payload('view_submission', 'UOTHER', {
      view: { ...edit, state: { values: proposed } },
    });
    assert.deepEqual(await blocked.json(), { response_action: 'clear' });
    await eventually(
      async () =>
        (await db.collection('entryDrafts').findOne({ _id: draftId }))?.errorCode ===
        'SCORING_UPDATE_IN_PROGRESS',
    );
    const retained = await db.collection('entryDrafts').findOne({ _id: draftId });
    assert.equal(retained?.values.temperatureF, '-10');
    assert.equal(retained?.status, 'editing');
    assert.equal((await db.collection('entries').findOne({ entryId: entry.entryId }))?.version, 1);
    assert.match(summary.text, /2 points/);
    await recoverFromReceipt();
    const recoveredVersion = JSON.parse(String(currentEditor()?.private_metadata)).version;
    await s.payload('block_actions', 'UOTHER', {
      view: { ...currentEditor(), state: { values: proposed } },
      actions: [{ type: 'button', action_id: 'yeti_manual_review' }],
    });
    await eventually(
      () => JSON.parse(String(currentEditor()?.private_metadata)).version > recoveredVersion,
    );
    assert.equal(
      (await db.collection('entryDrafts').findOne({ _id: draftId }))?.errorCode,
      'SCORING_UPDATE_IN_PROGRESS',
    );

    // The normal season Modify route discovers and resumes durable work without a status button.
    await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_settings_season', value: entry.seasonId }],
    });
    await eventually(() => !!latest('yeti_scoring_progress'));
    const progress = latest('yeti_scoring_progress');
    assert.ok(progress);
    assert.match(JSON.stringify(progress), new RegExp(String(season.label)));
    await eventually(
      async () =>
        (await db.collection('scoringRecalculations').findOne({ _id: operation._id }))?.status ===
        'completed',
    );
    await eventually(() => summary.text.includes('4 points'));
    await eventually(() =>
      [...s.views.values()].some(
        (view) => view.type === 'home' && /Scoring update completed/.test(JSON.stringify(view)),
      ),
    );
    const completedHome = [...s.views.values()].findLast((view) => view.type === 'home');
    assert.doesNotMatch(
      JSON.stringify(completedHome),
      /Scoring proposal retained|Applied policies and entry scores have not changed/,
    );
    assert.equal(
      (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.revision,
      1,
    );
    assert.equal((await db.collection('entries').findOne({ entryId: entry.entryId }))?.version, 1);
    const report = await s.runtime.reportSnapshots.create(c);
    assert.equal(report.shareable, true);
    assert.deepEqual(
      report.rows.map((r) => [r.points, r.qualifyingDays, r.attendanceCount]),
      [[4, 1, 1]],
    );

    await eventually(() => currentEditor()?.callback_id === 'yeti_manual_submit');
    const stale = await s.payload('view_submission', 'UOTHER', {
      view: { ...currentEditor(), state: { values: proposed } },
    });
    assert.deepEqual(await stale.json(), { response_action: 'clear' });
    await eventually(
      async () =>
        (await db.collection('entryDrafts').findOne({ _id: draftId }))?.errorCode ===
        'REVIEW_SCORING_POLICY_REQUIRED',
    );
    await recoverFromReceipt();
    assert.equal(
      (await db.collection('entries').findOne({ entryId: entry.entryId }))?.temperatureF,
      20,
    );
    const jobsBeforeReview = await db
      .collection('operationalJobs')
      .countDocuments({ type: 'manual-entry-save' });
    for (let i = 0; i < 2; i++) {
      const version = JSON.parse(String(currentEditor()?.private_metadata)).version;
      assert.equal(currentEditor()?.callback_id, 'yeti_manual_review_submit');
      const reviewed = await s.payload('view_submission', 'UOTHER', {
        view: { ...currentEditor(), state: { values: proposed } },
      });
      assert.equal(reviewed.status, 200);
      const ack = await reviewed.json();
      assert.equal(ack.response_action, 'update');
      s.views.set(activeViewId, { ...ack.view, id: activeViewId });
      assert.ok(JSON.parse(String(currentEditor()?.private_metadata)).version > version);
      assert.equal(
        await db.collection('operationalJobs').countDocuments({ type: 'manual-entry-save' }),
        jobsBeforeReview,
      );
      assert.equal(
        (await db.collection('entries').findOne({ entryId: entry.entryId }))?.version,
        1,
      );
    }
    const readyToSave = currentEditor();
    assert.ok(readyToSave);
    assert.equal((readyToSave.submit as { text: string }).text, 'Save');
    const fresh = await db.collection('entryDrafts').findOne({ _id: draftId });
    assert.equal(fresh?.configurationRevision, 1);
    assert.equal(fresh?.errorCode, undefined);
    assert.equal(fresh?.values.temperatureF, '-10');
    const changed = await s.payload('view_submission', 'UOTHER', {
      view: { ...currentEditor(), state: { values: proposed } },
    });
    assert.deepEqual(await changed.json(), { response_action: 'clear' });
    await eventually(
      async () =>
        (await db.collection('entries').findOne({ entryId: entry.entryId }))?.version === 2,
    );
    await eventually(() => summary.text.includes('<@UOTHER>'));
    assert.match(summary.text, /4 points/);
    assert.equal(s.messages.size, 1);
    await assert.rejects(
      s.runtime.reportSnapshots.assertCurrent(c, report.reportId),
      /READ_REFRESH_REQUIRED/,
    );
    // A fresh shared edit advances through Preview, Apply and result in the same modal.
    const { preview: finalPreview, viewId: scoringViewId } = await policyPreview(7);
    const modalIdsBeforeApply = [...s.views.keys()];
    const applying = await submitPrivate(finalPreview, {
      reason: field('Season-only points update'),
    });
    assert.equal(applying.response_action, 'update');
    assert.match(JSON.stringify(applying.view), /Applying changes/);
    await eventually(
      () =>
        s.views.get(scoringViewId)?.callback_id === 'yeti_scoring_progress' &&
        /Changes published/.test(JSON.stringify(s.views.get(scoringViewId))),
    );
    assert.match(JSON.stringify(s.views.get(scoringViewId)), new RegExp(String(season.label)));
    const newModals = [...s.views.entries()].filter(
      ([key, view]) => !modalIdsBeforeApply.includes(key) && view.type === 'modal',
    );
    assert.equal(
      newModals.length,
      0,
      'Preview, application and result remain in the original modal',
    );
    await eventually(() => summary.text.includes('7 points'));
    assert.equal(
      (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.revision,
      1,
    );
    assert.equal((await db.collection('entries').findOne({ entryId: entry.entryId }))?.version, 2);
    const currentReport = await s.runtime.reportSnapshots.create(c);
    assert.deepEqual(
      currentReport.rows.map((r) => [r.points, r.qualifyingDays, r.attendanceCount]),
      [[7, 1, 1]],
    );
    await eventually(
      async () =>
        (await db
          .collection('operationalJobs')
          .countDocuments({ status: { $in: ['pending', 'leased', 'sending'] } })) === 0,
    );
  } finally {
    await s.close();
  }
});
