import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSourceInbox,
  provisionIngestionIndexes,
} from '../../../src/modules/f3-ingestion/inbox.ts';
import { manualDatabase } from '../../fixtures/manual-database.ts';

const event = {
  teamId: 'TONE',
  eventId: 'Ev1',
  channelId: 'CAO',
  messageTs: '1795400000.000001',
  order: '00001795400000000001',
  deleted: false,
};
test('durable inbox deduplicates delivery, orders edits, fences stale workers and retains deletion tombstones', async () => {
  const f = await manualDatabase();
  try {
    await provisionIngestionIndexes(f.db);
    const inbox = createSourceInbox(f.db, f.client, () => f.now);
    assert.equal(await inbox.receive(f.context, event, 1), 'accepted');
    assert.equal(await inbox.receive(f.context, event, 1), 'duplicate');
    const first = await inbox.claim();
    assert.ok(first);
    await inbox.receive(f.context, { ...event, eventId: 'Ev2', order: '00001795400000000002' }, 1);
    const session = f.client.startSession();
    try {
      await assert.rejects(
        () => session.withTransaction(() => inbox.fence(f.context, first, session)),
        /SOURCE_CHANGED/,
      );
    } finally {
      await session.endSession();
    }
    const next = await inbox.claim();
    assert.equal(next?.version, 2);
    await inbox.finish(f.context, first, 'synced', 'SAVED', 300000);
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.status, 'leased');
    await inbox.receive(
      f.context,
      { ...event, eventId: 'Ev3', order: '00001795400000000003', deleted: true },
      1,
    );
    await inbox.receive(f.context, { ...event, eventId: 'Ev4', order: '00001795400000000001' }, 1);
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.status, 'deleted');
    assert.equal(await inbox.claim(), null);
    assert.equal(await f.db.collection('eventInbox').countDocuments(), 4);
  } finally {
    await f.harness.close();
  }
});

import { spawnSync } from 'node:child_process';

test('an abruptly exited source worker leaves a recoverable lease, never an immediate second owner', async () => {
  const f = await manualDatabase();
  try {
    await provisionIngestionIndexes(f.db);
    let clock = f.now;
    const inbox = createSourceInbox(f.db, f.client, () => clock);
    await inbox.receive(f.context, event, 1);
    const moduleUrl = new URL('../../../src/modules/f3-ingestion/inbox.ts', import.meta.url).href;
    const child = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import {MongoClient} from 'mongodb';import {createSourceInbox} from ${JSON.stringify(moduleUrl)};const client=new MongoClient(process.env.TEST_SOURCE_URI);await client.connect();const inbox=createSourceInbox(client.db(process.env.TEST_SOURCE_DB),client,()=>new Date('2026-11-23T12:00:00Z'));const row=await inbox.claim();if(!row)process.exit(2);process.exit(0);`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, TEST_SOURCE_URI: f.harness.uri, TEST_SOURCE_DB: f.db.databaseName },
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(await inbox.claim(), null);
    clock = new Date(clock.getTime() + 120001);
    const recovered = await inbox.claim();
    assert.ok(recovered);
    assert.equal(recovered.version, 1);
    assert.equal(recovered.attempts, 2);
    assert.equal(await f.db.collection('eventInbox').countDocuments(), 1);
  } finally {
    await f.harness.close();
  }
});
