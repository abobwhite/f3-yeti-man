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
      const previousIds = new Set(s.views.keys());
      const previousHash = v?.hash;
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
      await eventually(() =>
        ['yeti_browser_open', 'yeti_browser_modify', 'yeti_browser_lifecycle'].includes(action_id)
          ? [...s.views.entries()].some(
              ([id, next]) =>
                !previousIds.has(id) &&
                (next.callback_id === 'yeti_browser' ||
                  next.callback_id === 'yeti_browser_confirm' ||
                  next.callback_id === 'yeti_manual_submit' ||
                  JSON.stringify(next.blocks).includes('"type":"alert"')),
            )
          : !!v && s.views.get(String(v.id))?.hash !== previousHash,
      );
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
    const detailFooter = requireCurrent();
    assert.deepEqual(detailFooter.submit, { type: 'plain_text', text: 'Back' });
    const backResponse = await s.payload('view_submission', 'UADMIN', {
      view: { ...detailFooter, state: { values: {} } },
    });
    assert.equal(backResponse.status, 200);
    const backAck = await backResponse.json();
    assert.equal(backAck.response_action, 'update');
    // Slack applies the HTTP response after processBeforeResponse completes the listener,
    // so it must not overwrite an earlier API update with a loading placeholder.
    s.views.set(String(detailFooter.id), { ...detailFooter, ...backAck.view });
    await eventually(() => s.views.get(String(detailFooter.id))?.callback_id === 'yeti_browser');
    assert.doesNotMatch(JSON.stringify(current()), /Loading entries/);
    assert.equal(
      (await db.collection('adminBrowserStates').findOne({ _id: current()?.private_metadata }))
        ?.query.status,
      'all',
    );
    await action('yeti_browser_detail', target);

    await action('yeti_browser_lifecycle', target);
    const cancel = requireCurrent();
    assert.match(JSON.stringify(cancel), /Confirm archive/);
    assert.deepEqual(cancel.close, { type: 'plain_text', text: 'Back' });
    assert.ok(cancel.previous_view_id);
    await s.payload('view_closed', 'UADMIN', { view: cancel });
    assert.equal(
      s.views.get(String(cancel.previous_view_id))?.callback_id,
      'yeti_browser_detail_view',
    );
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
    await eventually(async () =>
      String(
        (await db.collection('homeResults').findOne({ teamId: 'TLOCAL', actorUserId: 'UADMIN' }))
          ?.message,
      ).includes('Entry archived'),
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
    await eventually(async () =>
      String(
        (await db.collection('homeResults').findOne({ teamId: 'TLOCAL', actorUserId: 'UADMIN' }))
          ?.message,
      ).includes('Entry restored'),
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
    await eventually(async () =>
      String(
        (await db.collection('homeResults').findOne({ teamId: 'TLOCAL', actorUserId: 'UADMIN' }))
          ?.message,
      ).includes('Entry saved'),
    );
    assert.equal(
      (await db.collection('homeResults').findOne({ teamId: 'TLOCAL', actorUserId: 'UADMIN' }))
        ?.status,
      'success',
    );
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

    await action('yeti_browser_pax', undefined, undefined, 'UADMIN', 'UPAX');
    await action(
      'yeti_browser_modify',
      JSON.stringify({ stateId: view().private_metadata, entryId: saved.entryId }),
    );
    const paxEditor = [...s.views.values()].findLast((v) => v.callback_id === 'yeti_manual_submit');
    assert.ok(paxEditor);
    const paxSave = await s.payload('view_submission', 'UADMIN', {
      view: {
        ...paxEditor,
        state: {
          values: {
            pax: { value: { selected_users: ['UOTHER'] } },
            historical_0: { value: { selected_options: [] } },
          },
        },
      },
    });
    assert.equal(JSON.parse(await paxSave.text()).response_action, 'clear');
    await eventually(
      async () => (await s.runtime.entries.getEntry(c, saved.entryId)).version === 5,
    );
    await eventually(async () =>
      String(
        (await db.collection('homeResults').findOne({ teamId: 'TLOCAL', actorUserId: 'UADMIN' }))
          ?.message,
      ).includes('no longer matches'),
    );
    await eventually(() =>
      [...s.views.values()].some(
        (v) => v.type === 'home' && JSON.stringify(v).includes('no longer matches'),
      ),
    );
    await action('yeti_browser_open');
    assert.match(JSON.stringify(view()), /No entries match/);
    assert.equal(
      (await db.collection('adminBrowserStates').findOne({ _id: String(view().private_metadata) }))
        ?.query.paxUserId,
      'UPAX',
    );
    await action('yeti_browser_clear');
    const originalEntry = await s.runtime.entries.getEntry(c, saved.entryId);
    await db.collection('entries').insertMany(
      Array.from({ length: 94 }, (_, i) => {
        const id = crypto.randomUUID(),
          time = `${String(6 + Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`;
        return {
          ...originalEntry,
          _id: id,
          entryId: id,
          workoutReference: {
            ...originalEntry.workoutReference,
            localStartTime: time,
            startAtUtc: new Date(`${day}T${time}:00Z`),
          },
        };
      }),
    );
    await action('yeti_browser_open');
    const listRows = () =>
      (view().blocks as { accessory?: { action_id: string; value: string } }[]).filter(
        (b) => b.accessory?.action_id === 'yeti_browser_detail',
      );
    assert.equal(listRows().length, 92);
    const continuation = (view().blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_browser_continue');
    assert.ok(continuation);
    const cursor = JSON.parse(continuation.value).cursor;
    await action('yeti_browser_continue', continuation.value);
    assert.equal(listRows().length, 3);
    await action('yeti_browser_open');
    assert.equal(listRows().length, 3);
    const position = await db
      .collection('adminBrowserStates')
      .findOne({ _id: String(view().private_metadata) });
    assert.equal(position?.cursor, cursor);
    // Concurrent corrections can invalidate the last segment; reopen a valid segment with the same query.
    const trailing = listRows().map(
      (row) => JSON.parse(row.accessory?.value ?? '').entryId as string,
    );
    for (const [i, id] of trailing.entries()) {
      const entry = await s.runtime.entries.getEntry(c, id);
      await s.runtime.entries.saveEntry(
        c,
        {
          entryId: id,
          reference: {
            ...entry.workoutReference,
            localStartTime: `08:0${i}`,
            paxUserIds: entry.paxUserIds,
          },
          temperatureF: entry.temperatureF,
          reason: 'Move across browser boundary',
        },
        entry.version,
        config.revision,
        crypto.randomUUID(),
      );
    }
    await action('yeti_browser_open');
    assert.equal(listRows().length, 92);
    const reset = await db
      .collection('adminBrowserStates')
      .findOne({ _id: String(view().private_metadata) });
    assert.equal(reset?.cursor, undefined);
    assert.equal(reset?.query.status, 'all');
    const next = (view().blocks as { elements?: { action_id: string; value: string }[] }[])
      .flatMap((b) => b.elements ?? [])
      .find((b) => b.action_id === 'yeti_browser_continue');
    assert.ok(next);
    await action('yeti_browser_continue', next.value);
    assert.equal(listRows().length, 3);
    const expiring = JSON.parse(next.value).cursor;

    await db
      .collection('adminEntryCursors')
      .updateOne({ _id: expiring }, { $set: { expiresAt: new Date(0) } });
    await action('yeti_browser_open');
    assert.equal(listRows().length, 92);
    const refreshed = await db
      .collection('adminBrowserStates')
      .findOne({ _id: String(view().private_metadata) });
    assert.equal(refreshed?.cursor, undefined);
    assert.equal(refreshed?.query.status, 'all');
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
