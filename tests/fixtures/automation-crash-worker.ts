import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { createLedgerReportReads } from '../../src/modules/entry-ledger/report-reads.ts';
import { createSeasonProvider } from '../../src/modules/entry-ledger/seasons.ts';
import { createAutomationEngine } from '../../src/modules/reporting/automation-engine.ts';
import { createConfigurationProvider } from '../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../src/modules/workspace-foundation/context.ts';
import { createOperationRepository } from '../../src/modules/workspace-foundation/operations.ts';
import { fixtureDirectoryFromAudit } from './f3-directory.ts';

const uri = process.env.SCHEDULE_TEST_URI ?? '';
const database = process.env.SCHEDULE_TEST_DATABASE ?? '';
assert.ok(['127.0.0.1', 'localhost'].includes(new URL(uri).hostname));
assert.match(database, /^f3_yeti_test_[a-f0-9]{32}$/);
const now = () => new Date(process.env.SCHEDULE_TEST_NOW ?? 'invalid');
assert.ok(Number.isFinite(now().getTime()));
const client = await new MongoClient(uri).connect();
const db = client.db(database);
const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
const configuration = createConfigurationProvider(db, contexts, now, fixtureDirectoryFromAudit(db));
const seasons = createSeasonProvider(db, contexts, now);
configuration.registerSetupCheck(seasons.rawSeasonReadiness);
const ledger = createLedgerReportReads({
  db,
  client,
  authorize: contexts.assertActive,
  readConfigured: configuration.readConfigured,
  now,
});
const operations = createOperationRepository(db, contexts.assertActive);
const engine = createAutomationEngine({
  db,
  client,
  contexts,
  configuration,
  ledger,
  operations,
  now,
  catalog: async (c) => ({
    config: await configuration.assertConfigured(c),
    seasons: await seasons.listSeasons(c),
  }),
  authorize: async () => {},
  preparePost: async () => () => {
    // Actual process termination after durable sending intent and final fences.
    process.kill(process.pid, 'SIGKILL');
    throw new Error('UNREACHABLE');
  },
});
const job = await operations.claim();
assert.ok(job);
assert.equal(job.type, 'scheduled-report');
await engine.deliver(job);
throw new Error('Expected the writer to be killed before completing.');
