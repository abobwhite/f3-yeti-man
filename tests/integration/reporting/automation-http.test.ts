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
    assert.match(JSON.stringify(await premature.json()), /Preview the current settings/);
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
    await action('yeti_automation_resume', current('yeti_automation_list'), String(saved._id));
    const activeFields = {
      ...fields,
      frequency: { value: { selected_option: { value: 'daily' } } },
      state: { value: { selected_option: { value: 'enabled' } } },
      time: { value: { value: new Date(Date.now() - 60000).toISOString().slice(11, 16) } },
    };
    const activePreview = await previewSettings(activeFields);
    assert.equal(activePreview.close && (activePreview.close as { text: string }).text, 'Back');
    const activeSaved = await s.payload('view_submission', 'UADMIN', {
      view: { ...activePreview, state: { values: {} } },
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
    assert.doesNotMatch(posted.text, /<@|UADMIN|UPAX/);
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
    assert.match(JSON.stringify(s.responses.at(-1)?.blocks), /<@UADMIN>|<@UPAX>/);
    assert.equal(JSON.stringify(posted.blocks), before);
  } finally {
    await s.close();
  }
});
