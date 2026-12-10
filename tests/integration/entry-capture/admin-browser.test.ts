import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed Home browser, filters, private correction, Cancel and audited archive/restore retain state without source changes', async () => {
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    end = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
      automaticBackblastRepliesEnabled: false,
      seasons: [{ selector: 'test', label: 'Test', startDate: day, endDate: end }],
    },
  });
  try {
    const { db, client } = s.harness.connection;
    await eventually(
      async () => (await db.collection('regionConfigurations').countDocuments()) === 1,
    );
    const contexts = createWorkspaceContextProvider(db, client, 'ALOCAL');
    const c = await contexts.resolveWorkspaceContext({
      teamId: 'TLOCAL',
      actorUserId: 'UADMIN',
      appId: 'ALOCAL',
    });
    const config = await db.collection('regionConfigurations').findOne({ teamId: 'TLOCAL' });
    assert.ok(config);
    const saved = await s.runtime.entries.saveEntry(
      c,
      {
        reference: {
          aoId: config.aos[0].aoId,
          localDate: day,
          localStartTime: '05:30',
          timezone: 'UTC',
          paxUserIds: ['UPAX'],
        },
        temperatureF: 20,
        reason: 'Browser fixture',
      },
      0,
      config.revision,
      'fixture',
    );
    await eventually(() => s.messages.size === 1);
    const view = () => {
      const result = [...s.views.values()].findLast((v) => v.callback_id === 'yeti_browser');
      assert.ok(result, JSON.stringify([...s.views.values()]));
      return result;
    };
    const current = () =>
      [...s.views.values()].findLast((v) => String(v.callback_id).startsWith('yeti_browser'));
    const requireCurrent = () => {
      const result = current();
      assert.ok(result);
      return result;
    };
    async function action(
      action_id: string,
      value?: string,
      base?: Record<string, unknown>,
      actor = 'UADMIN',
      selected?: string,
    ) {
      const v = base ?? current();
      const old = JSON.stringify([...s.views]);
      const response = await s.payload('block_actions', actor, {
        container: { type: 'view' },
        ...(v ? { view: v } : {}),
        actions: [
          {
            type: selected ? 'static_select' : 'button',
            action_id,
            ...(selected ? { selected_option: { value: selected } } : { value }),
          },
        ],
      });
      assert.equal(response.status, 200);
      await eventually(() => JSON.stringify([...s.views]) !== old);
    }
    await action('yeti_browser_open');
    assert.ok(view());
    assert.match(JSON.stringify(view()), /Smoke AO/);
    const original = view();
    await action('yeti_browser_status', undefined, undefined, 'UADMIN', 'all');
    assert.ok(view(), JSON.stringify([...s.views.values()]));
    assert.match(JSON.stringify(view()), /All/);
    const remembered = String(view().private_metadata);
    const optionsResponse = await s.payload('block_suggestion', 'UADMIN', {
      view: view(),
      action_id: 'yeti_browser_ao',
      value: '',
    });
    assert.equal(optionsResponse.status, 200);
    assert.match(await optionsResponse.text(), /Smoke AO/);
    for (const field of ['season', 'pax']) {
      const response = await s.payload('block_suggestion', 'UADMIN', {
        view: view(),
        action_id: `yeti_browser_${field}`,
        value: '',
      });
      assert.equal(response.status, 200);
      assert.ok(JSON.parse(await response.text()).options.length);
    }
    const target = JSON.stringify({ stateId: remembered, entryId: saved.entryId });
    await action('yeti_browser_detail', target);
    assert.match(JSON.stringify(current()), /PAX/);
    await action('yeti_browser_lifecycle', target);
    const cancel = requireCurrent();
    assert.match(JSON.stringify(cancel), /Confirm archive/);
    await s.payload('view_closed', 'UADMIN', { view: cancel });
    assert.equal((await s.runtime.entries.getEntry(c, saved.entryId)).status, 'active');
    const missing = await s.payload('view_submission', 'UADMIN', {
      view: { ...cancel, state: { values: { reason: { value: { value: '' } } } } },
    });
    assert.equal(JSON.parse(await missing.text()).response_action, 'errors');
    const submitted = await s.payload('view_submission', 'UADMIN', {
      view: { ...cancel, state: { values: { reason: { value: { value: 'Mistaken entry' } } } } },
    });
    assert.equal(JSON.parse(await submitted.text()).response_action, 'clear');
    await eventually(
      async () => (await s.runtime.entries.getEntry(c, saved.entryId)).status === 'archived',
    );
    await eventually(() =>
      [...s.messages.values()].some((m) => m.text.includes('Archived — excluded')),
    );
    assert.equal(
      await db.collection('entryRevisions').countDocuments({ entryId: saved.entryId }),
      2,
    );
    await action('yeti_browser_open', undefined, original);
    assert.match(JSON.stringify(view()), /Archived/);
    assert.equal(
      (
        await db
          .collection('adminBrowserStates')
          .findOne({ _id: view().private_metadata as string })
      )?.query.status,
      'all',
    );
    const restoredTarget = JSON.stringify({
      stateId: view().private_metadata,
      entryId: saved.entryId,
    });
    await action('yeti_browser_detail', restoredTarget);
    assert.ok(!JSON.stringify(current()).includes('yeti_browser_modify'));
    await action('yeti_browser_lifecycle', restoredTarget);
    const restore = requireCurrent();
    assert.match(JSON.stringify(restore), /Confirm restore/);
    await s.payload('view_submission', 'UADMIN', {
      view: { ...restore, state: { values: { reason: { value: { value: 'Restore test' } } } } },
    });
    await eventually(
      async () => (await s.runtime.entries.getEntry(c, saved.entryId)).status === 'active',
    );
    await action('yeti_browser_open');
    const editable = JSON.stringify({ stateId: view().private_metadata, entryId: saved.entryId });
    await action('yeti_browser_modify', editable);
    const editor = [...s.views.values()].findLast((v) => v.callback_id === 'yeti_manual_submit');
    assert.ok(editor);
    assert.ok(!JSON.stringify(editor).includes('AO is fixed'));
    await s.payload('view_closed', 'UADMIN', { view: editor });
    assert.equal((await s.runtime.entries.getEntry(c, saved.entryId)).version, 3);
    await action('yeti_browser_open');
    await action(
      'yeti_browser_modify',
      JSON.stringify({ stateId: view().private_metadata, entryId: saved.entryId }),
    );
    const saveEditor = [...s.views.values()].findLast(
      (v) => v.callback_id === 'yeti_manual_submit',
    );
    assert.ok(saveEditor);
    const saveResponse = await s.payload('view_submission', 'UADMIN', {
      view: { ...saveEditor, state: { values: { temperature: { value: { value: '19' } } } } },
    });
    assert.equal(JSON.parse(await saveResponse.text()).response_action, 'clear');
    await eventually(
      async () => (await s.runtime.entries.getEntry(c, saved.entryId)).version === 4,
    );
    assert.equal((await s.runtime.entries.getEntry(c, saved.entryId)).temperatureF, 19);
    await action('yeti_browser_open');
    assert.match(JSON.stringify(view()), /19°F/);
    assert.equal(
      (
        await db
          .collection('adminBrowserStates')
          .findOne({ _id: view().private_metadata as string })
      )?.query.status,
      'all',
    );
    // Another local member cannot reuse the admin's list or detail token.
    await action('yeti_browser_open', undefined, undefined, 'UOTHER');
    assert.ok(
      [...s.views.values()].some((v) => JSON.stringify(v).includes('admin access is required')),
    );
    assert.ok(!s.f3Requests.some((u) => u.pathname === '/v1/event-instance'));
  } finally {
    await s.close();
  }
});
