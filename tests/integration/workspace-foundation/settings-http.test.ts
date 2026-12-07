import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed initial setup stages Administrators last, then shared standalone editors isolate Save and Cancel', async () => {
  const s = await httpSmoke();
  const db = s.harness.connection.db;
  const field = (value: string) => ({ value: { value } });
  const latest = (callback: string) =>
    [...s.views.values()].findLast((v) => v.callback_id === callback);
  async function action(
    actor: string,
    actionId: string,
    value?: string,
    view?: Record<string, unknown>,
    values = {},
  ) {
    const response = await s.payload('block_actions', actor, {
      ...(view ? { view: { ...view, state: { values } } } : {}),
      actions: [{ type: 'button', action_id: actionId, ...(value ? { value } : {}) }],
    });
    assert.equal(response.status, 200);
  }
  async function submit(actor: string, view: Record<string, unknown>, values = {}) {
    const response = await s.payload('view_submission', actor, {
      view: { ...view, state: { values } },
    });
    assert.equal(response.status, 200);
    const ack = await response.json();
    if (ack.response_action === 'update')
      s.views.set(String(view.id), { ...ack.view, id: view.id });
    return ack;
  }
  async function open(actor: string, actionId: string, value?: string) {
    const before = [...s.views.keys()];
    await action(actor, actionId, value);
    await eventually(() =>
      [...s.views.entries()].some(
        ([id, v]) => !before.includes(id) && v.callback_id === 'yeti_setup_submit',
      ),
    );
    const view = latest('yeti_setup_submit');
    assert.ok(view);
    return view;
  }
  try {
    let view = await open('UADMIN', 'yeti_setup_open');
    const wizardId = String(view.id);
    const current = () => {
      const value = s.views.get(wizardId);
      assert.ok(value);
      return value;
    };
    assert.match(JSON.stringify(view), /Step 1 of 7/);
    await submit('UADMIN', view, {
      f3_region: { wizard_field_region: { selected_option: { value: '10' } } },
      timezone: { value: { selected_option: { value: 'America/Chicago' } } },
    });
    view = current();
    const draft = await db
      .collection('configurationDrafts')
      .findOne({ _id: JSON.parse(String(view.private_metadata)).id });
    assert.ok(draft);
    assert.equal(draft.route.step, 'aos');
    const aoId = String(draft.content.aos[0].id);
    await action('UADMIN', 'wizard_edit_ao', aoId, view);
    await eventually(() => /AO channel/.test(JSON.stringify(current())));
    await submit('UADMIN', current(), { ao_channel: { value: { selected_channel: 'CAO' } } });
    await submit('UADMIN', current()); // AOs → Seasons
    await submit('UADMIN', current()); // Seasons → Temperature ranges & points
    assert.match(JSON.stringify(current()), /Temperature ranges & points/);
    await submit('UADMIN', current()); // Scoring → Integrations
    await submit('UADMIN', current(), { source_user: { value: { selected_user: 'UBOT' } } });
    assert.match(JSON.stringify(current()), /Administrators/);
    assert.match(JSON.stringify(current()), /Step 6 of 7/);
    const selectedAdmins = { admins: { value: { selected_users: ['UADMIN', 'UOTHER'] } } };
    await submit('UADMIN', current(), selectedAdmins);
    assert.equal(await db.collection('regionConfigurations').countDocuments({}), 0);
    assert.deepEqual((await db.collection('regions').findOne({ teamId: 'TLOCAL' }))?.adminUserIds, [
      'UADMIN',
    ]);
    await action('UADMIN', 'wizard_back', undefined, current());
    await eventually(() => /Step 6 of 7/.test(JSON.stringify(current())));
    assert.match(JSON.stringify(current()), /UOTHER/);
    await submit('UADMIN', current(), selectedAdmins);
    const oldReview = structuredClone(current());
    assert.match(JSON.stringify(oldReview), /Designated administrators/);
    const accepted = await submit('UADMIN', current());
    assert.equal(accepted.response_action, 'clear');
    await eventually(
      async () =>
        (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.revision === 1,
    );
    assert.deepEqual((await db.collection('regions').findOne({ teamId: 'TLOCAL' }))?.adminUserIds, [
      'UADMIN',
      'UOTHER',
    ]);
    await eventually(() =>
      [...s.views.values()].some(
        (v) => v.type === 'home' && /Administrators/.test(JSON.stringify(v)),
      ),
    );
    const home = [...s.views.values()].findLast((v) => v.type === 'home');
    assert.doesNotMatch(
      JSON.stringify(home),
      /yeti_setup_open|yeti_setup_resume|yeti_settings_scoring|Competition setup is confirmed|Edit configuration|Open latest scoring preview|Scoring update status/,
    );
    assert.match(JSON.stringify(home), /yeti_settings_region/);
    assert.match(JSON.stringify(home), /yeti_settings_season/);
    const configBefore = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.ok(configBefore);
    const seasonsBefore = await db.collection('seasons').find({}).toArray();
    assert.equal(seasonsBefore.length, 1);
    assert.ok(seasonsBefore[0].scoring);
    const legacyScoring = await open(
      'UADMIN',
      'yeti_settings_scoring',
      String(seasonsBefore[0].seasonId),
    );
    assert.match(JSON.stringify(legacyScoring), /Season details/);
    await s.payload('view_closed', 'UADMIN', { view: legacyScoring });

    // The ordinary designated member gets the same integration field blocks used in setup.
    const cancelled = await open('UOTHER', 'yeti_settings_integrations');
    assert.match(JSON.stringify(cancelled), /F3 Nation app user/);
    await action('UOTHER', 'wizard_toggle_replies', undefined, cancelled);
    await eventually(() =>
      /Automatic Backblast replies: \*Off\*/.test(
        JSON.stringify(s.views.get(String(cancelled.id))),
      ),
    );
    const cancelView = s.views.get(String(cancelled.id));
    assert.ok(cancelView);
    await s.payload('view_closed', 'UOTHER', { view: cancelView });
    assert.deepEqual(
      await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }),
      configBefore,
    );
    const integrations = await open('UOTHER', 'yeti_settings_integrations');
    await action('UOTHER', 'wizard_toggle_replies', undefined, integrations);
    await eventually(() =>
      /Automatic Backblast replies: \*Off\*/.test(
        JSON.stringify(s.views.get(String(integrations.id))),
      ),
    );
    const integrationCurrent = () => {
      const value = s.views.get(String(integrations.id));
      assert.ok(value);
      return value;
    };
    await submit('UOTHER', integrationCurrent(), {
      source_user: { value: { selected_user: 'UBOT' } },
    });
    assert.equal((await submit('UOTHER', integrationCurrent())).response_action, 'clear');
    await eventually(
      async () =>
        (await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }))?.revision === 2,
    );
    const afterIntegration = await db
      .collection('regionConfigurations')
      .findOne({ teamId: 'TLOCAL' });
    assert.ok(afterIntegration);
    assert.equal(afterIntegration.automaticBackblastRepliesEnabled, false);
    assert.deepEqual(afterIntegration.aos, configBefore.aos);
    assert.deepEqual(afterIntegration.scoringBands, configBefore.scoringBands);
    assert.equal(afterIntegration.timezone, configBefore.timezone);
    assert.deepEqual(await db.collection('seasons').find({}).toArray(), seasonsBefore);

    // A season Modify reuses setup's exact single-season fields and changes no regional group.
    const season = seasonsBefore[0];
    const seasonView = await open('UOTHER', 'yeti_settings_season', season.seasonId);
    assert.match(JSON.stringify(seasonView), /season_label/);
    assert.match(JSON.stringify(seasonView), /season_start/);
    assert.match(JSON.stringify(seasonView), /season_end/);
    await submit('UOTHER', seasonView, {
      season_label: field('Updated season'),
      season_start: { value: { selected_date: season.startDate } },
      season_end: { value: { selected_date: season.endDate } },
    });
    const review = s.views.get(String(seasonView.id));
    assert.ok(review);
    assert.equal((await submit('UOTHER', review)).response_action, 'clear');
    await eventually(
      async () =>
        (await db.collection('seasons').findOne({ seasonId: season.seasonId }))?.label ===
        'Updated season',
    );
    assert.deepEqual(
      await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }),
      afterIntegration,
    );
    assert.deepEqual(
      (await db.collection('seasons').findOne({ seasonId: season.seasonId }))?.scoring,
      season.scoring,
    );

    const draftsBeforeStaleOpen = await db.collection('configurationDrafts').countDocuments({});
    await action('UADMIN', 'yeti_setup_open');
    await eventually(() =>
      [...s.views.values()].some((v) => v.callback_id === 'yeti_setup_status'),
    );
    assert.equal(
      await db.collection('configurationDrafts').countDocuments({}),
      draftsBeforeStaleOpen,
    );
    const stale = await submit('UADMIN', oldReview);
    assert.equal(stale.response_action, 'update');
    assert.deepEqual(
      await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' }),
      afterIntegration,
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
