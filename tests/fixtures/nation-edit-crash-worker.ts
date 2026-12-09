import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { createNationEditRepository } from '../../src/modules/entry-capture/nation-edit-repository.ts';

const uri = process.env.NATION_TEST_URI ?? '',
  database = process.env.NATION_TEST_DATABASE ?? '',
  expected = process.env.NATION_TEST_OPERATION;
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(uri).hostname));
assert.match(database, /^f3_yeti_test_[a-f0-9]{32}$/);
const now = new Date(process.env.NATION_TEST_NOW ?? 'invalid');
assert.ok(Number.isFinite(now.getTime()));
const client = await new MongoClient(uri).connect();
const repository = createNationEditRepository(client.db(database), () => now),
  row = await repository.claim();
assert.ok(row);
assert.equal(row.operationId, expected);
await repository.writing(row, {
  eventInstanceId: row.eventInstanceId,
  regionId: 10,
  aoId: 20,
  localDate: '2026-11-23',
  temperatureF: row.temperatureF ?? 20.5,
  operationId: row.operationId,
  actor: { nationUserId: 7, teamId: row.teamId, userId: row.actorUserId },
  replace: false,
});
process.kill(process.pid, 'SIGKILL');
