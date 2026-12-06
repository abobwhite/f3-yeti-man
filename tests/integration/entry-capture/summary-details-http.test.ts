import assert from 'node:assert/strict';
import test from 'node:test';
import { createSeasonProvider } from '../../../src/modules/entry-ledger/seasons.ts';
import { createWorkspaceContextProvider } from '../../../src/modules/workspace-foundation/context.ts';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('signed summary disclosure updates one canonical message, rejects stale or forged origins and preserves ledger history', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      f3NationRegionId: 10,
      timezone: 'UTC',
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
    },
  });
  const db = s.harness.connection.db;
  try {
    await eventually(
      async () =>
        (await db.collection('regionConfigurations').countDocuments({ teamId: 'TLOCAL' })) === 1,
    );
    await s.command('UADMIN', 'CAO');
    await eventually(() =>
      [...s.views.values()].some((v) => v.callback_id === 'yeti_manual_submit'),
    );
    const draft = [...s.views.values()].findLast((v) => v.callback_id === 'yeti_manual_submit');
    assert.ok(draft);
    await s.payload('view_submission', 'UADMIN', {
      view: {
        ...draft,
        state: {
          values: {
            date: {
              manual_field: {
                selected_date: new Date(Date.now() - 86_400_000).toISOString().slice(0, 10),
              },
            },
            time_0: { manual_field: { selected_option: { value: '05:15' } } },
            temperature: { value: { value: '20' } },
            pax: { value: { selected_users: ['UPAX'] } },
            offset: { value: { value: '' } },
          },
        },
      },
    });
    await eventually(() => s.messages.size === 1);
    const message = [...s.messages.values()][0];
    const blocks = () => JSON.stringify(message.blocks);
    const control = () => {
      const buttons = message.blocks.flatMap(
        (block) => (block as { elements?: { action_id: string; value: string }[] }).elements ?? [],
      );
      const result = buttons.find((button) => button.action_id === 'yeti_entry_details');
      assert.ok(result);
      return result;
    };
    const click = (
      button: ReturnType<typeof control>,
      channelId = message.channel,
      messageTs = message.ts,
    ) =>
      s.payload('block_actions', 'UOTHER', {
        container: { type: 'message', channel_id: channelId, message_ts: messageTs },
        channel: { id: channelId },
        actions: [{ type: 'button', ...button }],
      });
    assert.doesNotMatch(blocks(), /Created by/);
    const initial = control();
    await Promise.all([click(initial), click(initial)]);
    await eventually(() => blocks().includes('Created by'));
    assert.match(blocks(), /yeti_entry_modify/);
    const collapse = control();
    await click(collapse);
    await eventually(() => !blocks().includes('Created by'));
    // Replay an older expand action and forge both kinds of message origin.
    await click(initial);
    await click(control(), 'COTHER');
    await click(control(), message.channel, '999.999');
    assert.doesNotMatch(blocks(), /Created by/);
    const entry = await db.collection('entries').findOne({ teamId: 'TLOCAL' });
    assert.ok(entry);
    const view = await db.collection('entryMessageViews').findOne({ entryId: entry.entryId });
    assert.equal(view?.detailsRevision, 2);
    assert.equal(view?.detailsExpanded, false);
    assert.equal(s.messages.size, 1);
    assert.equal(entry.version, 1);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 1);
    assert.equal(await db.collection('operationReceipts').countDocuments({}), 1);
    // Lock/unlock must refresh the existing message without a disclosure click.
    const contexts = createWorkspaceContextProvider(db, s.harness.connection.client, 'ALOCAL');
    const context = await contexts.resolveWorkspaceContext({
      teamId: 'TLOCAL',
      actorUserId: 'UADMIN',
      appId: 'ALOCAL',
    });
    const seasons = createSeasonProvider(db, contexts);
    const season = await db
      .collection('seasons')
      .findOne({ teamId: 'TLOCAL', seasonId: entry.seasonId });
    assert.ok(season);
    const locked = await seasons.setSeasonLock(
      context,
      season.seasonId,
      true,
      season.version,
      'lock-summary',
      'Read-only summaries',
    );
    await eventually(() => !blocks().includes('yeti_entry_modify'));
    assert.match(blocks(), /Season locked/);
    assert.doesNotMatch(blocks(), /Created by/);
    await seasons.setSeasonLock(
      context,
      season.seasonId,
      false,
      locked.version,
      'unlock-summary',
      'Editable summaries',
    );
    await eventually(() => blocks().includes('yeti_entry_modify'));
    assert.doesNotMatch(blocks(), /Season locked/);
    assert.equal(s.messages.size, 1);
    assert.deepEqual(await db.collection('entries').findOne({ _id: entry._id }), entry);
    assert.equal(await db.collection('entryRevisions').countDocuments({}), 1);
  } finally {
    await s.close();
  }
});
