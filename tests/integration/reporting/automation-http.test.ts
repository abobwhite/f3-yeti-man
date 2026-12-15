import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed scheduled-report UI previews ordered sections, saves paused explicitly, discards cancellation and rejects non-admins', async () => {
  const start = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const end = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      automaticBackblastRepliesEnabled: false,
      seasons: [{ selector: 'test', label: 'Test season', startDate: start, endDate: end }],
    },
  });
  try {
    const db = s.harness.connection.db;
    await eventually(async () => (await db.collection('seasons').countDocuments()) === 1);
    const season = await db.collection('seasons').findOne();
    assert.ok(season);
    async function action(
      id: string,
      view?: Record<string, unknown>,
      value?: string,
      actor = 'UADMIN',
    ) {
      const response = await s.payload('block_actions', actor, {
        ...(view ? { view, container: { type: 'view' } } : {}),
        actions: [{ type: 'button', action_id: id, ...(value ? { value } : {}) }],
      });
      assert.equal(response.status, 200);
    }
    const current = (callback: string) => {
      const view = [...s.views.values()].findLast((v) => v.callback_id === callback);
      assert.ok(view, JSON.stringify([...s.views.values()]));
      return view;
    };
    async function previewSettings(fields: Record<string, unknown>) {
      const ids = new Set(s.views.keys());
      await action('yeti_automation_preview', {
        ...current('yeti_automation_save'),
        state: { values: fields },
      });
      await eventually(() =>
        [...s.views.entries()].some(
          ([id, v]) =>
            !ids.has(id) &&
            v.callback_id === 'yeti_automation_save' &&
            JSON.stringify(v.title).includes('Report preview'),
        ),
      );
      return current('yeti_automation_save');
    }
    await action('yeti_automation_open');
    await eventually(() =>
      [...s.views.values()].some((v) => v.callback_id === 'yeti_automation_list'),
    );
    await action('yeti_automation_new', current('yeti_automation_list'));
    const premature = await s.payload('view_submission', 'UADMIN', {
      view: { ...current('yeti_automation_save'), state: { values: {} } },
    });
    const required = await premature.json();
    assert.match(JSON.stringify(required), /Complete the required fields/);
    const initialEditor = current('yeti_automation_save');
    s.views.set(String(initialEditor.id), { ...initialEditor, ...required.view });
    assert.equal(await db.collection('reportAutomations').countDocuments(), 0);
    const fields = {
      name: { value: { value: 'Weekly results' } },
      season: { yeti_automation_season: { selected_option: { value: season.seasonId } } },
      channel: { value: { selected_conversation: 'CAO' } },
      frequency: { value: { selected_option: { value: 'weekly' } } },
      weekday: { value: { selected_option: { value: '1' } } },
      time: { value: { value: '08:00' } },
      state: { value: { selected_option: { value: 'paused' } } },
    };
    await s.payload('block_actions', 'UADMIN', {
      view: {
        ...current('yeti_automation_save'),
        state: {
          values: {
            ...fields,
            frequency: { yeti_automation_frequency: { selected_option: { value: 'daily' } } },
          },
        },
      },
      container: { type: 'view' },
      actions: [
        {
          type: 'static_select',
          action_id: 'yeti_automation_frequency',
          selected_option: { value: 'daily' },
        },
      ],
    });
    const daily = current('yeti_automation_save');
    assert.doesNotMatch(JSON.stringify(daily), /Weekday|"block_id":"weekday"/);
    assert.match(JSON.stringify(daily), /Weekly results/);
    await s.payload('block_actions', 'UADMIN', {
      view: {
        ...daily,
        state: {
          values: {
            ...fields,
            frequency: { yeti_automation_frequency: { selected_option: { value: 'weekly' } } },
          },
        },
      },
      container: { type: 'view' },
      actions: [
        {
          type: 'static_select',
          action_id: 'yeti_automation_frequency',
          selected_option: { value: 'weekly' },
        },
      ],
    });
    assert.match(JSON.stringify(current('yeti_automation_save')), /"text":"Day"/);
    await action(
      'yeti_automation_section',
      { ...current('yeti_automation_save'), state: { values: fields } },
      '0',
    );
    const section = current('yeti_automation_section_save');
    const used = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...section,
        state: {
          values: {
            report: { yeti_automation_type: { selected_option: { value: 'cold' } } },
            ao_cold: { yeti_automation_scope: { selected_option: { value: 'region' } } },
            details_cold: { value: { selected_options: [] } },
            rows: { value: { value: '1' } },
          },
        },
      },
    });
    assert.equal(used.status, 200);
    assert.equal(await used.text(), '');
    s.views.delete(String(section.id));
    let preview = await previewSettings(fields);
    assert.match(JSON.stringify(preview), /Report preview/);
    assert.match(JSON.stringify(preview), /Cold Leaderboard/);
    assert.match(JSON.stringify(preview), /Paused: no posts/);
    assert.match(JSON.stringify(preview), /Destination.*<#CAO>/);
    const parentId = String(preview.previous_view_id);
    assert.equal(
      JSON.parse(String(s.views.get(parentId)?.private_metadata)).version,
      JSON.parse(String(preview.private_metadata)).version,
    );
    const normalSave = s.runtime.reportAutomations.save;
    try {
      s.runtime.reportAutomations.save = async () => {
        throw new Error('REPORT_AO_UNKNOWN');
      };
      const rejectedPreview = await s.payload('view_submission', 'UADMIN', {
        view: { ...preview, state: { values: {} } },
      });
      const rejection = await rejectedPreview.json();
      assert.equal(rejection.response_action, 'update');
      assert.equal(rejection.view.title.text, 'Report preview');
      assert.equal(rejection.view.blocks[0].type, 'alert');
      assert.match(JSON.stringify(rejection.view), /Use Back to change settings/);
      assert.equal(
        JSON.parse(String(s.views.get(parentId)?.private_metadata)).version,
        JSON.parse(String(rejection.view.private_metadata)).version,
      );
      preview = { ...preview, ...rejection.view };
      s.views.set(String(preview.id), preview);
    } finally {
      s.runtime.reportAutomations.save = normalSave;
    }
    // Native Back pops only the preview; the retained editor has the current server revision.
    s.views.delete(String(preview.id));
    preview = await previewSettings(fields);
    assert.equal(await db.collection('reportAutomations').countDocuments(), 0);
    const response = await s.payload('view_submission', 'UADMIN', {
      view: { ...preview, state: { values: {} } },
    });
    assert.equal((await response.json()).response_action, 'clear');
    await eventually(async () => (await db.collection('reportAutomations').countDocuments()) === 1);
    const saved = await db.collection('reportAutomations').findOne();
    assert.ok(saved);
    assert.equal(saved.input.state, 'paused');
    assert.equal(saved.input.sections[0].type, 'cold');
    await action('yeti_automation_open');
    await action('yeti_automation_edit', current('yeti_automation_list'), String(saved._id));
    const cancelled = current('yeti_automation_save');
    await s.payload('view_closed', 'UADMIN', { view: cancelled });
    assert.equal((await db.collection('reportAutomations').findOne())?.version, saved.version);
    const oldIds = new Set(s.views.keys());
    await action('yeti_automation_open', undefined, undefined, 'UOTHER');
    assert.ok(
      [...s.views.entries()].some(
        ([id, v]) => !oldIds.has(id) && JSON.stringify(v).includes('admin access'),
      ),
    );
    assert.equal(s.messages.size, 0);
    const context = await createWorkspaceContextProvider(
      db,
      s.harness.connection.client,
      'ALOCAL',
    ).resolveWorkspaceContext({ teamId: 'TLOCAL', actorUserId: 'UADMIN', appId: 'ALOCAL' });
    const config = await db.collection('regionConfigurations').findOne();
    assert.ok(config);
    await s.runtime.entries.saveEntry(
      context,
      {
        reference: {
          aoId: config.aos[0].aoId,
          localDate: start,
          localStartTime: '05:30',
          timezone: 'UTC',
          paxUserIds: ['UADMIN', 'UPAX'],
        },
        temperatureF: 20,
        reason: 'Synthetic schedule report fixture',
      },
      0,
      config.revision,
      'schedule-report-entry',
    );
    await action('yeti_automation_open');
    await action('yeti_automation_edit', current('yeti_automation_list'), String(saved._id));
    const activeFields = {
      ...fields,
      frequency: { value: { selected_option: { value: 'daily' } } },
      state: { value: { selected_option: { value: 'enabled' } } },
      time: { value: { value: new Date(Date.now() - 60000).toISOString().slice(11, 16) } },
    };
    const activeSaved = await s.payload('view_submission', 'UADMIN', {
      view: { ...current('yeti_automation_save'), state: { values: activeFields } },
    });
    assert.equal((await activeSaved.json()).response_action, 'clear');
    await eventually(
      async () => (await db.collection('reportAutomations').findOne())?.version === 2,
    );
    // Simulate a process resuming one minute after its already-approved schedule became due.
    await db
      .collection('reportAutomations')
      .updateOne(
        { _id: saved._id },
        { $set: { notBefore: new Date(Date.now() - 86400000), nextCheckAt: new Date(0) } },
      );
    await s.runtime.reportAutomationEngine.tick();
    await eventually(
      async () =>
        (await db
          .collection('operationalJobs')
          .countDocuments({ type: 'scheduled-report', status: 'succeeded' })) === 1,
    );
    const posted = [...s.messages.values()].find((message) =>
      JSON.stringify(message.blocks).includes('yeti_automation_expand'),
    );
    assert.ok(posted);
    assert.doesNotMatch(posted.text, /<@|UADMIN|UPAX|Scheduled:/);
    assert.match(JSON.stringify(posted.blocks), /<@UADMIN>/);
    assert.doesNotMatch(JSON.stringify(posted.blocks), /<@UPAX>/); // Top 1 excludes the other PAX.
    assert.doesNotMatch(JSON.stringify(posted.blocks), /&lt;@/);
    const expand = (posted.blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_automation_expand');
    assert.ok(expand);
    const responses = s.responses.length;
    const before = JSON.stringify(posted.blocks);
    await s.payload('block_actions', 'UOTHER', {
      response_url: `${process.env.SLACK_API_URL}response`,
      container: { type: 'message', channel_id: posted.channel, message_ts: posted.ts },
      channel: { id: posted.channel },
      actions: [{ ...expand, type: 'button' }],
    });
    await eventually(() => s.responses.length > responses);
    assert.equal(s.responses.at(-1)?.response_type, 'ephemeral');
    assert.match(String(s.responses.at(-1)?.text), /Yeti Man Cold Leaderboard/);
    assert.match(JSON.stringify(s.responses.at(-1)?.blocks), /<@UADMIN>/);
    assert.match(JSON.stringify(s.responses.at(-1)?.blocks), /<@UPAX>/);
    assert.equal(JSON.stringify(posted.blocks), before);
    // Real signed submissions exercise fast error/retry and slow Home outcomes without preview.
    const save = s.runtime.reportAutomations.save;
    const homeContains = (text: string) => {
      const home = [...s.views.values()].findLast((v) => v.type === 'home');
      return JSON.stringify(home).includes(text);
    };
    async function edit() {
      await action('yeti_automation_open');
      await action('yeti_automation_edit', current('yeti_automation_list'), String(saved._id));
      return current('yeti_automation_save');
    }
    try {
      s.runtime.reportAutomations.save = async () => {
        throw new Error('REPORT_AO_UNKNOWN');
      };
      const oldEditor = await edit();
      const fastStart = Date.now();
      const fastError = await s.payload('view_submission', 'UADMIN', {
        view: { ...oldEditor, state: { values: fields } },
      });
      const failed = await fastError.json();
      assert.ok(Date.now() - fastStart < 3000);
      assert.equal(failed.response_action, 'update');
      assert.equal(failed.view.blocks[0].type, 'alert');
      assert.equal(failed.view.blocks[0].level, 'error');
      assert.match(JSON.stringify(failed.view), /Choose a local AO/);
      assert.match(JSON.stringify(failed.view), /Weekly results/);
      assert.equal((await db.collection('reportAutomations').findOne())?.version, 2);
      const retryEditor = { ...oldEditor, ...failed.view };
      s.views.set(String(oldEditor.id), retryEditor);
      s.runtime.reportAutomations.save = save;
      const retried = await s.payload('view_submission', 'UADMIN', {
        view: { ...retryEditor, state: { values: fields } },
      });
      assert.equal((await retried.json()).response_action, 'clear');
      await eventually(
        async () => (await db.collection('reportAutomations').findOne())?.version === 3,
      );
      await eventually(() => homeContains('Scheduled report saved.'));
      const retryId = JSON.parse(String(retryEditor.private_metadata)).id;
      await eventually(
        async () =>
          (await db.collection('operationalJobs').countDocuments({
            type: 'automation-save',
            payloadRef: retryId,
            status: 'succeeded',
          })) === 1,
      );
      const attempts = await db
        .collection('operationalJobs')
        .find({
          type: 'automation-save',
          payloadRef: retryId,
        })
        .sort({ createdAt: 1 })
        .toArray();
      assert.equal(attempts.length, 2);
      assert.deepEqual(
        attempts.map((a) => a.status),
        ['failed', 'succeeded'],
      );
      assert.notEqual(attempts[0].operationKey, attempts[1].operationKey);

      for (const fail of [true, false]) {
        s.runtime.reportAutomations.save = async (...args) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2500));
          if (fail) throw new Error('REPORT_AO_UNKNOWN');
          return save(...args);
        };
        const slowEditor = await edit();
        const slowStart = Date.now();
        const slow = await s.payload('view_submission', 'UADMIN', {
          view: { ...slowEditor, state: { values: fields } },
        });
        assert.equal((await slow.json()).response_action, 'clear');
        assert.ok(Date.now() - slowStart < 3000, 'slow work must not hold the Slack response');
        await eventually(() =>
          homeContains(fail ? 'Scheduled report not saved.' : 'Scheduled report saved.'),
        );
        // Closing the old modal is final: completion never sends it a view update.
        assert.equal(s.views.get(String(slowEditor.id)), slowEditor);
      }
      assert.equal((await db.collection('reportAutomations').findOne())?.version, 4);
    } finally {
      s.runtime.reportAutomations.save = save;
    }
    // Status actions persist immediately, retain filter context, and never open an editor.
    await action('yeti_automation_open');
    const listView = current('yeti_automation_list');
    await action('yeti_automation_manage', listView, String(saved._id));
    const initialManage = current('yeti_automation_manage_view');
    const initialButtons = (
      initialManage.blocks as { elements?: { action_id: string; value?: string }[] }[]
    ).flatMap((b) => b.elements ?? []);
    const resume = initialButtons.find((b) => b.action_id === 'yeti_automation_resume');
    assert.ok(resume);
    await action('yeti_automation_resume', initialManage, resume.value);
    const manage = current('yeti_automation_manage_view');
    const control = (id: string, view = current('yeti_automation_manage_view')) => {
      const blocks = view.blocks as {
        elements?: { action_id: string; value?: string; confirm?: unknown }[];
      }[];
      const button = blocks.flatMap((b) => b.elements ?? []).find((b) => b.action_id === id);
      assert.ok(button);
      return button;
    };
    const archive = control('yeti_automation_archive', manage);
    assert.ok(archive.confirm); // Slack only dispatches this action after confirmation.
    await action('yeti_automation_pause', manage, control('yeti_automation_pause').value);
    assert.equal((await db.collection('reportAutomations').findOne())?.input.state, 'paused');
    const viewsBeforeResume = s.views.size;
    await action(
      'yeti_automation_resume',
      current('yeti_automation_manage_view'),
      control('yeti_automation_resume').value,
    );
    assert.equal((await db.collection('reportAutomations').findOne())?.input.state, 'enabled');
    assert.equal(s.views.size, viewsBeforeResume);
    assert.match(JSON.stringify(current('yeti_automation_manage_view')), /🟢 Enabled/);
    // Replaying an old version cannot change the report again.
    const versionBefore = (await db.collection('reportAutomations').findOne())?.version;
    await action('yeti_automation_archive', manage, archive.value);
    assert.equal((await db.collection('reportAutomations').findOne())?.version, versionBefore);
    assert.match(JSON.stringify(current('yeti_automation_manage_view')), /"type":"alert"/);
    assert.ok(control('yeti_automation_archive'));
    await action('yeti_automation_manage', listView, String(saved._id));
    await action(
      'yeti_automation_archive',
      current('yeti_automation_manage_view'),
      control('yeti_automation_archive').value,
    );
    assert.equal((await db.collection('reportAutomations').findOne())?.input.state, 'archived');
    assert.equal(s.views.get(String(manage.id))?.callback_id, 'yeti_automation_list');
    assert.doesNotMatch(JSON.stringify(s.views.get(String(manage.id))), /Weekly results/);
    await action('yeti_automation_filter', s.views.get(String(manage.id)), 'true');
    const archivedList = s.views.get(String(manage.id));
    assert.match(JSON.stringify(archivedList), /⚪ Archived/);
    await action('yeti_automation_manage', archivedList, String(saved._id));
    await action(
      'yeti_automation_unarchive',
      current('yeti_automation_manage_view'),
      control('yeti_automation_unarchive').value,
    );
    assert.equal((await db.collection('reportAutomations').findOne())?.input.state, 'paused');
    const back = await s.payload('view_submission', 'UADMIN', {
      view: { ...current('yeti_automation_manage_view'), state: { values: {} } },
    });
    const backResult = await back.json();
    assert.equal(backResult.view.callback_id, 'yeti_automation_list');
    assert.match(JSON.stringify(backResult.view), /Hide archived/);
    await action(
      'yeti_automation_resume',
      current('yeti_automation_manage_view'),
      control('yeti_automation_resume').value,
    );
  } finally {
    await s.close();
  }
});
