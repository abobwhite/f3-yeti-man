import assert from 'node:assert/strict';
import test from 'node:test';
import { eventually, httpSmoke } from '../../fixtures/http-smoke.ts';

test('a rejected seed actor cannot grant access or break successful OAuth and normal setup', async () => {
  const s = await httpSmoke({
    seedProfile: {
      teamId: 'TLOCAL',
      adminUserId: 'UOTHER',
      f3NationRegionId: 10,
      aos: [{ f3NationAoId: 20, channelId: 'CAO' }],
    },
  });
  try {
    const db = s.harness.connection.db;
    assert.equal(await db.collection('installations').countDocuments({ active: true }), 1);
    // Wait until the post-OAuth seed has attempted its normal authorization boundary.
    await eventually(
      async () => (await db.collection('regions').countDocuments({ teamId: 'TLOCAL' })) === 1,
    );
    assert.equal(await db.collection('regionConfigurations').countDocuments({}), 0);
    assert.equal(await db.collection('seasons').countDocuments({}), 0);
    assert.deepEqual((await db.collection('regions').findOne({ teamId: 'TLOCAL' }))?.adminUserIds, [
      'UADMIN',
    ]);
    await s.command('UADMIN', 'CAO');
    await eventually(() => s.responses.length > 0);
    assert.equal(s.responses[0].response_type, 'ephemeral');
    assert.match(
      String(s.responses[0].text),
      /F3 Nation App region, regional API key, and timezone/,
    );
    assert.equal(s.messages.size, 0);
  } finally {
    await s.close();
  }
});
