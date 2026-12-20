import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('local signed HTTP flow confirms setup, private Save/Modify/Cancel and real durable summary delivery', async () => {
  const s = await httpSmoke();
  const db = s.harness.connection.db;
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const field = (value: string) => ({ value: { value } });
  const modal = () =>
    [...s.views.values()].findLast((view) =>
      ['yeti_manual_submit', 'yeti_manual_review_submit'].includes(String(view.callback_id)),
    );
  try {
    // Readiness stays enforced before the real admin confirmation path.
    assert.equal((await s.command('UADMIN', 'CAO')).status, 200);
    assert.equal(await db.collection('entryDrafts').countDocuments({}), 0);
    await eventually(() => s.responses.length > 0);
    assert.equal(s.responses[0].response_type, 'ephemeral');
    assert.match(
      String(s.responses[0].text),
      /F3 Nation App region, regional API key, and timezone/,
    );
    assert.equal(s.views.size, 0);

    const opened = await s.payload('block_actions', 'UADMIN', {
      actions: [{ action_id: 'yeti_setup_open', block_id: 'setup', type: 'button' }],
    });
    assert.equal(opened.status, 200);
    await eventually(() =>
      [...s.views.values()].some((view) => view.callback_id === 'yeti_setup_submit'),
    );
    let setup = [...s.views.values()].find((view) => view.callback_id === 'yeti_setup_submit');
    assert.ok(setup);
    const setupViewId = String(setup.id);
    const setupDraftId = JSON.parse(String(setup.private_metadata)).id;
    const elements = () =>
      setup?.blocks as {
        block_id?: string;
        elements?: { action_id?: string; value?: string }[];
        accessory?: { action_id?: string; value?: string };
      }[];
    async function submitSetup(values: Record<string, unknown> = {}) {
      assert.ok(setup);
      const response = await s.payload('view_submission', 'UADMIN', {
        view: { ...setup, state: { values } },
      });
      assert.equal(response.status, 200);
      const ack = await response.json();
      if (ack.response_action === 'update')
        setup = { ...ack.view, id: setupViewId, hash: setup.hash };
      return ack;
    }
    async function setupAction(
      action: string,
      value?: string,
      values: Record<string, unknown> = {},
    ) {
      assert.ok(setup);
      const version = JSON.parse(String(setup.private_metadata)).version;
      const response = await s.payload('block_actions', 'UADMIN', {
        view: { ...setup, state: { values } },
        actions: [{ type: 'button', action_id: `wizard_${action}`, ...(value ? { value } : {}) }],
      });
      assert.equal(response.status, 200);
      await eventually(() => {
        const latest = s.views.get(setupViewId);
        return (
          latest?.callback_id === 'yeti_setup_submit' &&
          JSON.parse(String(latest.private_metadata)).version > version
        );
      });
      setup = s.views.get(setupViewId);
      assert.ok(setup);
    }
    const regionSuggestions = await s.payload('block_suggestion', 'UADMIN', {
      action_id: 'wizard_field_region',
      block_id: 'f3_region',
      value: 'Synthetic',
      view: setup,
    });
    assert.equal((await regionSuggestions.json()).options[0].value, '10');
    const deniedSuggestions = await s.payload('block_suggestion', 'UOTHER', {
      action_id: 'wizard_field_region',
      block_id: 'f3_region',
      value: 'Synthetic',
      view: setup,
    });
    assert.deepEqual(await deniedSuggestions.json(), { options: [] });
    await submitSetup({
      f3_region: { wizard_field_region: { selected_option: { value: '10' } } },
      timezone: { value: { selected_option: { value: 'America/Chicago' } } },
    });
    assert.match(JSON.stringify(setup), /Smoke AO/);
    assert.doesNotMatch(JSON.stringify(setup), /wizard_add_ao/);
    const setupAoId = elements()
      .flatMap((block) => (block.accessory ? [block.accessory] : []))
      .find((e) => e.action_id === 'wizard_edit_ao')?.value;
    assert.ok(setupAoId);
    await setupAction('edit_ao', setupAoId);
    assert.doesNotMatch(JSON.stringify(setup), /wizard_add_workout/);
    await submitSetup({ ao_channel: { value: { selected_channel: 'CAO' } } });
    await submitSetup(); // AO list -> seasons.
    const seasonId = elements()
      .flatMap((block) => block.elements ?? [])
      .find((e) => e.action_id === 'wizard_edit_season')?.value;
    assert.ok(seasonId);
    await setupAction('edit_season', seasonId);
    await submitSetup({
      season_label: field('Smoke'),
      season_start: { value: { selected_date: yesterday } },
      season_end: { value: { selected_date: tomorrow } },
    });
    await submitSetup(); // Seasons -> scoring.
    assert.match(JSON.stringify(setup), /number_input/);
    await submitSetup(); // Scoring -> integrations.
    await setupAction('toggle_replies');
    assert.match(JSON.stringify(setup), /Turn On/); // Replies are now Off.
    await submitSetup(); // Integrations -> Administrators.
    assert.match(JSON.stringify(setup), /Administrators/);
    assert.match(JSON.stringify(setup), /Step 6 of 7/);
    await submitSetup({ admins: { value: { selected_users: ['UADMIN'] } } }); // Administrators -> Review.
    assert.match(JSON.stringify(setup), /Confirm configuration/);
    assert.equal(await db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await db.collection('seasons').countDocuments({}), 0);
    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.deepEqual(await submitSetup(), { response_action: 'clear' });
    await eventually(
      async () =>
        (await db.collection('configurationDrafts').findOne({ _id: setupDraftId }))?.status ===
        'saved',
    );
    assert.equal(await db.collection('seasons').countDocuments({}), 1);
    const configuration = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.equal(configuration?.confirmedBy, 'UADMIN');
    assert.equal(configuration?.timezone, 'America/Chicago');
    assert.equal(configuration?.f3NationRegionId, 10);
    assert.equal('regionName' in (configuration ?? {}), false);
    assert.equal(configuration?.aos[0].f3NationAoId, 20);
    assert.ok(configuration);
    assert.equal('schedule' in configuration.aos[0], false);
    assert.ok(s.f3Requests.some((url) => url.pathname === '/v1/event'));
    assert.equal(await db.collection('configurationRevisions').countDocuments({}), 1);
    await eventually(() =>
      [...s.views.values()].some(
        (view) =>
          view.type === 'home' && JSON.stringify(view).includes('Initial configuration saved.'),
      ),
    );
    await s.command('UADMIN', 'CAO');
    await eventually(() => !!modal());
    const initial = modal();
    assert.ok(initial);
    assert.match(JSON.stringify(initial), /AO: Smoke AO/);
    assert.match(
      JSON.stringify(initial),
      /"initial_option":\{"text":\{"type":"plain_text","text":"05:30 America\/Chicago"\},"value":"05:30"\}/,
    );
    assert.equal(s.messages.size, 0);
    const suggestions = await s.payload('block_suggestion', 'UADMIN', {
      action_id: 'manual_field',
      block_id: 'time_0',
      value: '',
      view: initial,
    });
    const suggestionBody = await suggestions.json();
    assert.equal(suggestionBody.options.length, 96);
    assert.ok(suggestionBody.options.some((o: { value: string }) => o.value === '05:15'));
    const repeatedRead = new URLSearchParams({
      payload: JSON.stringify({
        type: 'block_suggestion',
        api_app_id: 'ALOCAL',
        team: { id: 'TLOCAL' },
        user: { id: 'UADMIN' },
        container: { type: 'view', view_id: initial.id },
        action_id: 'manual_field',
        block_id: 'time_0',
        value: '',
        view: initial,
      }),
    });
    const readTimestamp = String(Math.floor(Date.now() / 1000));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await s.send(repeatedRead, readTimestamp);
      assert.equal(result.status, 200);
      assert.equal((await result.json()).options.length, 96);
    }

    const custom = await s.payload('block_suggestion', 'UADMIN', {
      action_id: 'manual_field',
      block_id: 'time_0',
      value: '05:31',
      view: initial,
    });
    assert.equal((await custom.json()).options[0].value, '05:31');
    const foreign = await s.payload('block_suggestion', 'UOTHER', {
      action_id: 'manual_field',
      block_id: 'time_0',
      value: '',
      view: initial,
    });
    assert.deepEqual(await foreign.json(), { options: [] });
    await s.payload('view_closed', 'UADMIN', { view: initial });
    const initialId = JSON.parse(String(initial.private_metadata)).id;
    await eventually(
      async () =>
        !!(await db
          .collection('entryDrafts')
          .findOne({ _id: initialId, actorUserId: 'UADMIN', status: 'cancelled' })),
    );
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: initialId }),
      0,
    );

    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.equal(s.messages.size, 0);

    await s.command('UADMIN', 'COTHER');
    await eventually(() => !!modal() && modal()?.id !== initial.id);
    let draft = modal();
    assert.ok(draft);
    assert.match(JSON.stringify(draft), /static_select/);
    const config = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    const aoId = config?.aos[0].aoId;
    const values = {
      ao: { manual_field: { selected_option: { value: aoId } } },
      date: { manual_field: { selected_date: yesterday } },
      time_0: { manual_field: { selected_option: { value: '05:30' } } },
      temperature: field('20'),
      pax: { value: { selected_users: ['UPAX'] } },
      offset: field(''),
    };
    const future = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...draft,
        state: { values: { ...values, date: { manual_field: { selected_date: tomorrow } } } },
      },
    });
    assert.equal(future.status, 200);
    const invalid = await future.json();
    assert.equal(invalid.response_action, 'update');
    assert.match(JSON.stringify(invalid.view), /cannot be in the future/);
    assert.match(JSON.stringify(invalid.view), /"level":"error"/);
    assert.match(JSON.stringify(invalid.view), /"initial_value":"20"/);
    draft = { ...invalid.view, id: draft.id, hash: draft.hash };
    const futureDraftId = JSON.parse(String(draft.private_metadata)).id;
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: futureDraftId }),
      0,
    );
    assert.equal(
      (await db.collection('entryDrafts').findOne({ _id: futureDraftId }))?.status,
      'editing',
    );
    assert.equal(await db.collection('entries').countDocuments({}), 0);
    assert.equal(s.messages.size, 0);

    s.blockPublicSummaries(true);
    const originalModal = JSON.stringify(s.views.get(String(draft.id)));
    const accepted = await s.payload('view_submission', 'UADMIN', {
      view: { ...draft, state: { values } },
    });
    assert.equal(accepted.status, 200);
    assert.deepEqual(await accepted.json(), { response_action: 'clear' });
    await eventually(() =>
      [...s.privateMessages.values()].some((message) => /committed.*pending/i.test(message.text)),
    );
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    assert.equal(s.messages.size, 0);
    assert.equal(JSON.stringify(s.views.get(String(draft.id))), originalModal);
    const receiptCount = s.privateMessages.size;
    s.blockPublicSummaries(false);
    await eventually(() => s.messages.size === 1);
    await eventually(() =>
      [...s.privateMessages.values()].some(
        (message) =>
          message.text.includes('Your entry is committed.') && message.text.includes('View entry'),
      ),
    );
    assert.equal(s.privateMessages.size, receiptCount);
    await eventually(
      async () => (await db.collection('entryDrafts').countDocuments({ status: 'saved' })) === 1,
    );
    const saved = await db.collection('entries').findOne({ teamId: 'TLOCAL' });
    assert.ok(saved);
    const summary = [...s.messages.values()][0];
    assert.equal(summary.channel, 'CAO');
    assert.match(summary.text, /Created by\*: \*<@UADMIN>\*/);
    assert.match(summary.text, /2 points/);
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.paxUserIds, ['UPAX']);

    // A duplicate is rejected into the complete private draft, then corrected without rebuilding it.
    const beforeDuplicateModal = modal()?.id;
    await s.command('UADMIN', 'COTHER');
    await eventually(() => !!modal() && modal()?.id !== beforeDuplicateModal);
    const duplicateView = modal();
    assert.ok(duplicateView);
    const duplicateValues = {
      ...values,
      temperature: field('-10'),
      offset: field('-06:00'),
      pax: { value: { selected_users: ['UOTHER'] } },
    };
    const duplicateSave = await s.payload('view_submission', 'UADMIN', {
      view: { ...duplicateView, state: { values: duplicateValues } },
    });
    assert.deepEqual(await duplicateSave.json(), { response_action: 'clear' });
    const duplicateId = JSON.parse(String(duplicateView.private_metadata)).id;
    await eventually(
      async () =>
        (await db.collection('entryDrafts').findOne({ _id: duplicateId }))?.duplicate === true,
    );
    await eventually(() =>
      [...s.privateMessages.values()].some((message) =>
        JSON.stringify(message.blocks).includes(duplicateId),
      ),
    );
    assert.ok([...s.privateMessages.values()].every((message) => message.channel === 'DUADMIN'));
    const receipt = [...s.privateMessages.values()].find((message) =>
      JSON.stringify(message.blocks).includes(duplicateId),
    );
    assert.ok(receipt);
    assert.doesNotMatch(receipt.text, /\/yeti resume/);
    const resumeAction = (
      receipt.blocks as { elements?: { type: string; action_id: string; value: string }[] }[]
    )
      .flatMap((block) => block.elements ?? [])
      .find((action) => action.action_id === 'yeti_entry_resume');
    assert.ok(resumeAction);
    const recoveryClick = {
      container: { type: 'message', channel_id: receipt.channel, message_ts: receipt.ts },
      channel: { id: receipt.channel },
      actions: [resumeAction],
    };
    const retainedBeforeForeignClick = await db
      .collection('entryDrafts')
      .findOne({ _id: duplicateId });
    await s.payload('block_actions', 'UOTHER', recoveryClick);
    await eventually(() =>
      [...s.views.values()].some(
        (view) =>
          view.callback_id === 'yeti_manual_status' &&
          JSON.stringify(view).includes('Verify the AO'),
      ),
    );
    assert.deepEqual(
      await db.collection('entryDrafts').findOne({ _id: duplicateId }),
      retainedBeforeForeignClick,
    );
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    // The receipt button supplies a fresh trigger and opens only its actor's retained inputs.
    await s.payload('block_actions', 'UADMIN', recoveryClick);
    await eventually(() => !!modal() && modal()?.id !== duplicateView.id);
    const recovered = modal();
    assert.ok(recovered);
    assert.equal(recovered.callback_id, 'yeti_manual_review_submit');
    assert.equal((recovered.submit as { text: string }).text, 'Review');
    assert.match(JSON.stringify(recovered), /"level":"error"/);
    assert.match(JSON.stringify(recovered), /View existing entry/);
    const freshId = JSON.parse(String(recovered.private_metadata)).id;
    const fresh = await db.collection('entryDrafts').findOne({ _id: freshId });
    assert.equal(fresh?.errorCode, 'DRAFT_REVIEW_REQUIRED');
    assert.notEqual(freshId, duplicateId);
    const retained = await db.collection('entryDrafts').findOne({ _id: duplicateId });
    assert.deepEqual(retained?.values, {
      aoId,
      localDate: yesterday,
      localStartTime: '05:30',
      temperatureF: '-10',
      paxUserIds: ['UOTHER'],
      offset: '-06:00',
    });
    assert.deepEqual(fresh?.values, retained?.values);
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 1);
    const jobsBeforeReview = await db
      .collection('operationalJobs')
      .countDocuments({ type: 'manual-entry-save' });
    const reviewResponse = await s.payload('view_submission', 'UADMIN', {
      view: { ...recovered, state: { values: duplicateValues } },
    });
    const manualReviewAck = await reviewResponse.json();
    assert.equal(manualReviewAck.response_action, 'update');
    assert.equal(manualReviewAck.view.callback_id, 'yeti_manual_submit');
    assert.equal(manualReviewAck.view.submit.text, 'Save');
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ type: 'manual-entry-save' }),
      jobsBeforeReview,
    );
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    assert.deepEqual(
      (await db.collection('entryDrafts').findOne({ _id: freshId }))?.values,
      retained?.values,
    );
    await s.payload('view_closed', 'UADMIN', {
      view: { ...manualReviewAck.view, id: recovered.id },
    });
    assert.equal(await db.collection('entries').countDocuments({}), 1);

    const action = () => ({
      container: { type: 'message', channel_id: 'CAO', message_ts: summary.ts },
      channel: { id: 'CAO' },
      actions: [
        {
          action_id: 'yeti_entry_modify',
          block_id: 'modify',
          type: 'button',
          value: saved.entryId,
        },
      ],
    });
    const priorId = modal()?.id;
    await s.payload('block_actions', 'UOTHER', action());
    await eventually(() => !!modal() && modal()?.id !== priorId);
    const cancelled = modal();
    assert.ok(cancelled);
    const before = summary.text;
    await s.payload('view_closed', 'UOTHER', { view: cancelled });
    const cancelledId = JSON.parse(String(cancelled.private_metadata)).id;
    await eventually(
      async () =>
        !!(await db
          .collection('entryDrafts')
          .findOne({ _id: cancelledId, actorUserId: 'UOTHER', status: 'cancelled' })),
    );
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: cancelledId }),
      0,
    );

    assert.equal(summary.text, before);
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 1);

    await s.payload('block_actions', 'UOTHER', action());
    await eventually(() => !!modal() && modal()?.id !== cancelled.id);
    const edit = modal();
    assert.ok(edit);
    const edited = {
      ...values,
      temperature: field('0'),
      pax: { value: { selected_users: ['UOTHER'] } },
      historical_0: { value: { selected_options: [{ value: 'UPAX' }] } },
    };
    const modify = await s.payload('view_submission', 'UOTHER', {
      view: { ...edit, state: { values: edited } },
    });
    assert.equal(modify.status, 200);
    assert.deepEqual(await modify.json(), { response_action: 'clear' });
    await eventually(() => summary.text.includes('*Last modified by*: *<@UOTHER>*'));
    assert.match(summary.text, /Created by\*: \*<@UADMIN>\*/);
    assert.match(summary.text, /5 points/);
    const current = await db.collection('entries').findOne({ entryId: saved.entryId });
    assert.equal(current?.version, 2);
    assert.deepEqual(new Set(current?.paxUserIds), new Set(['UPAX', 'UOTHER']));
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 2);
    assert.equal(await db.collection('operationReceipts').countDocuments({}), 3);
    assert.equal(s.messages.size, 1);
    // A replayed/stale Cancel only closes that actor's disposable form.
    await s.payload('view_closed', 'UOTHER', { view: cancelled });
    assert.equal(
      (await db.collection('entryDrafts').findOne({ _id: cancelledId }))?.status,
      'cancelled',
    );
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 2);
    // Expire only an isolated HTTP fixture draft; never change the live sandbox clock/data.
    const previousModalId = modal()?.id;
    await s.command('UADMIN', 'CAO');
    await eventually(() => !!modal() && modal()?.id !== previousModalId);
    const expiring = modal();
    assert.ok(expiring);
    const expiringId = JSON.parse(String(expiring.private_metadata)).id;
    await db
      .collection('entryDrafts')
      .updateOne({ _id: expiringId }, { $set: { expiresAt: new Date(Date.now() - 1) } });
    const expired = await s.payload('view_submission', 'UADMIN', {
      view: { ...expiring, state: { values } },
    });
    assert.equal(expired.status, 200);
    const notice = await expired.json();
    assert.equal(notice.response_action, 'update');
    assert.equal(notice.view.submit, undefined);
    assert.equal('errors' in notice, false);
    assert.ok(notice.view.blocks.every((block: { type: string }) => block.type !== 'input'));
    assert.match(JSON.stringify(notice.view), /expired/);
    assert.match(JSON.stringify(notice.view), /inputs are retained/);
    assert.equal(notice.view.blocks[0].type, 'alert');
    assert.equal(notice.view.blocks[0].level, 'error');
    assert.equal(
      await db.collection('operationalJobs').countDocuments({ payloadRef: expiringId }),
      0,
    );
    assert.equal(await db.collection('entries').countDocuments({}), 1);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 2);
    assert.equal(s.messages.size, 1);
    await s.command('UADMIN', 'CAO');
    await eventually(() => !!modal() && modal()?.id !== expiring.id);
    assert.match(JSON.stringify(modal()), /Workout date/);
    // With processBeforeResponse enabled, submission acks are applied after the listener
    // returns. Queue + clear must win; workers publish outcomes to Home, never a modal
    // that a delayed loading acknowledgement can overwrite.
    const latestView = (callback: string) =>
      [...s.views.values()].findLast((v) => v.callback_id === callback);
    await s.payload('block_actions', 'UADMIN', {
      actions: [{ type: 'button', action_id: 'yeti_admins_open' }],
    });
    await eventually(() => !!latestView('yeti_admins_save'));
    const adminModal = latestView('yeti_admins_save');
    assert.ok(adminModal);
    const adminSave = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...adminModal,
        state: { values: { admins: { value: { selected_users: ['UADMIN'] } } } },
      },
    });
    assert.deepEqual(await adminSave.json(), { response_action: 'clear' });
    await eventually(
      async () => (await db.collection('adminSettingsAudit').countDocuments({})) === 2,
    );
    assert.deepEqual((await db.collection('regions').findOne({ teamId: 'TLOCAL' }))?.adminUserIds, [
      'UADMIN',
    ]);
    await eventually(() =>
      [...s.views.values()].some(
        (v) => v.type === 'home' && /admin.*saved/i.test(JSON.stringify(v)),
      ),
    );

    const configuredSeason = await db.collection('seasons').findOne({ teamId: 'TLOCAL' });
    assert.ok(configuredSeason);
    for (const locked of [true, false]) {
      const oldId = latestView('yeti_season_confirm')?.id;
      await s.payload('block_actions', 'UADMIN', {
        actions: [
          {
            type: 'external_select',
            action_id: 'yeti_season_preview',
            selected_option: { value: configuredSeason.seasonId },
          },
        ],
      });
      await eventually(
        () =>
          !!latestView('yeti_season_confirm') && latestView('yeti_season_confirm')?.id !== oldId,
      );
      const preview = latestView('yeti_season_confirm');
      assert.ok(preview);
      const response = await s.payload('view_submission', 'UADMIN', {
        view: { ...preview, state: { values: { reason: field('Isolated HTTP lifecycle check') } } },
      });
      assert.deepEqual(await response.json(), { response_action: 'clear' });
      await eventually(
        async () =>
          (await db.collection('seasons').findOne({ seasonId: configuredSeason.seasonId }))
            ?.locked === locked,
      );
    }

    const oldScoringPolicy = configuration.scoringPolicyId;
    const oldSeasonPolicy = (
      await db.collection('seasons').findOne({ seasonId: configuredSeason.seasonId })
    )?.scoring.applied.scoringPolicyId;
    async function openScoringPreview(points: number) {
      const before = latestView('yeti_setup_submit')?.id;
      await s.payload('block_actions', 'UADMIN', {
        actions: [
          { type: 'button', action_id: 'yeti_settings_season', value: configuredSeason.seasonId },
        ],
      });
      await eventually(
        () => !!latestView('yeti_setup_submit') && latestView('yeti_setup_submit')?.id !== before,
      );
      let editor = latestView('yeti_setup_submit');
      assert.ok(editor);
      const scoringViewId = String(editor.id);
      if (JSON.stringify(editor).includes('wizard_season_scoring')) {
        await s.payload('block_actions', 'UADMIN', {
          view: { ...editor, state: { values: {} } },
          actions: [{ type: 'button', action_id: 'wizard_season_scoring' }],
        });
        await eventually(() => /Preview changes/.test(JSON.stringify(s.views.get(scoringViewId))));
        editor = s.views.get(scoringViewId);
        assert.ok(editor);
      }
      const draftId = JSON.parse(String(editor.private_metadata)).id;
      const privateDraft = await db.collection('configurationDrafts').findOne({ _id: draftId });
      assert.ok(privateDraft);
      const keep = privateDraft.content.bands[0].id;
      for (const band of privateDraft.content.bands.slice(1)) {
        const current = s.views.get(scoringViewId);
        assert.ok(current);
        const version = JSON.parse(String(current.private_metadata)).version;
        await s.payload('block_actions', 'UADMIN', {
          view: { ...current, state: { values: {} } },
          actions: [{ type: 'button', action_id: 'wizard_remove_band', value: band.id }],
        });
        await eventually(
          () => JSON.parse(String(s.views.get(scoringViewId)?.private_metadata)).version > version,
        );
      }
      const current = s.views.get(scoringViewId);
      assert.ok(current);
      const response = await s.payload('view_submission', 'UADMIN', {
        view: {
          ...current,
          state: {
            values: {
              [`band:${keep}:minF`]: field('-40'),
              [`band:${keep}:maxF`]: field('120'),
              [`band:${keep}:points`]: field(String(points)),
            },
          },
        },
      });
      const ack = await response.json();
      assert.equal(ack.response_action, 'update');
      assert.match(JSON.stringify(ack.view), /Calculating the impact/);
      s.views.set(scoringViewId, { ...ack.view, id: scoringViewId });
      await eventually(() => s.views.get(scoringViewId)?.callback_id === 'yeti_scoring_review');
      const preview = s.views.get(scoringViewId);
      assert.ok(preview);
      return preview;
    }
    const cancelledPreview = await openScoringPreview(2);
    const cancelledPreviewId = JSON.parse(String(cancelledPreview.private_metadata)).id;
    assert.equal(
      (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.scoringPolicyId,
      oldScoringPolicy,
    );
    assert.equal(
      (await db.collection('entries').findOne({ entryId: saved.entryId }))?.pointsPerPax,
      5,
    );
    assert.equal(await db.collection('scoringRecalculations').countDocuments({}), 0);
    assert.equal(s.messages.size, 1);
    assert.ok(s.methods.every((method) => !method.startsWith('f3.')));
    await s.payload('view_closed', 'UADMIN', { view: cancelledPreview });
    await eventually(
      async () =>
        (await db.collection('scoringPreviews').findOne({ _id: cancelledPreviewId }))?.status ===
        'cancelled',
    );
    assert.equal(await db.collection('scoringRecalculations').countDocuments({}), 0);
    assert.equal(
      (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.scoringPolicyId,
      oldScoringPolicy,
    );
    assert.equal(
      (await db.collection('seasons').findOne({ seasonId: configuredSeason.seasonId }))?.scoring
        .applied.scoringPolicyId,
      oldSeasonPolicy,
    );

    // Shared structured edits lead directly to impact/reason/Apply and result in this same modal.
    const confirmation = await openScoringPreview(4);
    assert.match(JSON.stringify(confirmation), /Apply changes/);
    assert.match(JSON.stringify(confirmation), /Reason \/ comment/);
    const applyAck = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...confirmation,
        state: { values: { reason: field('Isolated scoring lifecycle smoke') } },
      },
    });
    const queued = await applyAck.json();
    assert.equal(queued.response_action, 'update');
    assert.match(JSON.stringify(queued.view), /Applying changes/);
    const scoringViewId = String(confirmation.id);
    s.views.set(scoringViewId, { ...queued.view, id: scoringViewId });
    await eventually(
      () =>
        s.views.get(scoringViewId)?.callback_id === 'yeti_scoring_progress' &&
        /Changes published/.test(JSON.stringify(s.views.get(scoringViewId))),
    );
    assert.equal(
      (await db.collection('scoringRecalculations').findOne({ status: 'completed' }))?.seasons
        .length,
      1,
    );
    const applied = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.equal(applied?.scoringPolicyId, oldScoringPolicy);
    assert.equal(applied?.scoringUpdate, undefined);
    assert.notEqual(
      (await db.collection('seasons').findOne({ seasonId: configuredSeason.seasonId }))?.scoring
        .applied.scoringPolicyId,
      oldSeasonPolicy,
    );
    // Publication changes projections, preserving the original fact revision and score provenance.
    assert.equal((await db.collection('entries').findOne({ entryId: saved.entryId }))?.version, 2);
    assert.equal(
      (await db.collection('entries').findOne({ entryId: saved.entryId }))?.pointsPerPax,
      5,
    );
    await eventually(() => summary.text.includes('4 points'));
    assert.equal(s.messages.size, 1);
    const report = await s.runtime.reportSnapshots.create(
      await (async () => {
        const { createWorkspaceContextProvider } = await import(
          '../../../src/modules/workspace-foundation/context.ts'
        );
        return createWorkspaceContextProvider(
          db,
          s.harness.connection.client,
          'ALOCAL',
        ).resolveWorkspaceContext({ teamId: 'TLOCAL', actorUserId: 'UADMIN', appId: 'ALOCAL' });
      })(),
    );
    assert.equal(report.shareable, true);
    assert.equal(report.context.pending, false);
    assert.deepEqual(
      report.rows.map((row) => row.points),
      [4, 4],
    );
    await eventually(async () => {
      const outstanding = await db.collection('operationalJobs').countDocuments({
        type: 'scoring-activation',
        status: { $in: ['pending', 'leased', 'sending'] },
      });
      return outstanding === 0;
    });
  } finally {
    await s.close();
  }
});
