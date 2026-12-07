import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('Cancel discards season and scoring edits before preview, during loading and at impact', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
    },
  });
  const db = s.harness.connection.db;
  const field = (value: string) => ({ value: { value } });
  try {
    await eventually(async () => (await db.collection('seasons').countDocuments({})) === 1);
    const season = await db.collection('seasons').findOne({});
    assert.ok(season);
    const savedBands = season.scoring.applied.bands;
    const current = (id: string) => {
      const view = s.views.get(id);
      assert.ok(view);
      return view;
    };
    async function open(actionId = 'yeti_settings_season') {
      const before = new Set(s.views.keys());
      await s.payload('block_actions', 'UADMIN', {
        actions: [{ type: 'button', action_id: actionId, value: season.seasonId }],
      });
      await eventually(() =>
        [...s.views].some(([id, v]) => !before.has(id) && v.callback_id === 'yeti_setup_submit'),
      );
      const view = [...s.views].find(
        ([id, v]) => !before.has(id) && v.callback_id === 'yeti_setup_submit',
      )?.[1];
      assert.ok(view);
      return view;
    }
    async function action(view: Record<string, unknown>, actionId: string, values = {}) {
      const version = JSON.parse(String(view.private_metadata)).version;
      await s.payload('block_actions', 'UADMIN', {
        view: { ...view, state: { values } },
        actions: [{ type: 'button', action_id: actionId, value: '1' }],
      });
      await eventually(
        () => JSON.parse(String(current(String(view.id)).private_metadata)).version > version,
      );
      return current(String(view.id));
    }
    async function close(view: Record<string, unknown>, draftId: string) {
      assert.equal(view.notify_on_close, true);
      await s.payload('view_closed', 'UADMIN', { view });
      await eventually(
        async () =>
          (await db.collection('configurationDrafts').findOne({ _id: draftId }))?.status ===
          'cancelled',
      );
      const fresh = await open();
      const freshId = JSON.parse(String(fresh.private_metadata)).id;
      assert.notEqual(freshId, draftId);
      const draft = await db.collection('configurationDrafts').findOne({ _id: freshId });
      assert.ok(draft);
      assert.equal(draft.content.seasons[0].label, season.label);
      assert.deepEqual(
        draft.content.bands.map((b: { minF: string; maxF: string; points: string }) => ({
          minF: Number(b.minF),
          maxF: Number(b.maxF),
          points: Number(b.points),
        })),
        savedBands,
      );
      await s.payload('view_closed', 'UADMIN', { view: fresh });
    }
    for (const phase of ['season', 'scoring', 'loading', 'impact']) {
      let editor = await open(
        phase === 'scoring' ? 'yeti_settings_scoring' : 'yeti_settings_season',
      );
      const draftId = JSON.parse(String(editor.private_metadata)).id;
      if (phase !== 'scoring')
        editor = await action(editor, 'wizard_season_scoring', {
          season_label: field('Discard this label'),
        });
      const draft = await db.collection('configurationDrafts').findOne({ _id: draftId });
      assert.ok(draft);
      const band = draft.content.bands[0];
      const values = { [`band:${band.id}:points`]: field('99') };
      if (phase === 'season' || phase === 'scoring') {
        // Navigation persists unsaved changes within this editing session.
        editor = await action(editor, 'wizard_page_next', values);
        if (phase === 'season') editor = await action(editor, 'wizard_back');
        await close(editor, draftId);
      } else {
        const response = await s.payload('view_submission', 'UADMIN', {
          view: { ...editor, state: { values } },
        });
        const ack = await response.json();
        assert.equal(ack.response_action, 'update');
        assert.match(JSON.stringify(ack.view), /Calculating the impact/);
        if (phase === 'loading') await close({ ...ack.view, id: editor.id }, draftId);
        else {
          await eventually(() => current(String(editor.id)).callback_id === 'yeti_scoring_review');
          await close(current(String(editor.id)), draftId);
        }
      }
    }
    assert.equal(await db.collection('scoringRecalculations').countDocuments({}), 0);
    assert.equal(
      (await db.collection('seasons').findOne({ _id: season._id }))?.label,
      season.label,
    );
  } finally {
    await s.close();
  }
});
