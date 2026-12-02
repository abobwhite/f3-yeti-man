import { BSON, MongoClient } from 'mongodb';
import { createGenerationPublication } from '../../src/modules/entry-ledger/publish-generation.ts';
import { createConfigurationProvider } from '../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../src/modules/workspace-foundation/context.ts';
import { fixtureDirectoryFromAudit } from './f3-directory.ts';

const [uri, database, operation, boundary] = process.argv.slice(2);
if (
  !uri ||
  !database?.startsWith('f3_yeti_test_') ||
  !operation ||
  (boundary !== 'before' && boundary !== 'after')
)
  throw new Error('Isolated test target required');
const client = new MongoClient(uri);
await client.connect();
const db = client.db(database);
const contexts = createWorkspaceContextProvider(db, client, 'AAPP');
const context = await contexts.resolveWorkspaceContext({
  teamId: 'TONE',
  actorUserId: 'UADMIN',
  appId: 'AAPP',
});
const configuration = createConfigurationProvider(
  db,
  contexts,
  () => new Date(),
  fixtureDirectoryFromAudit(db),
);
const provider = createGenerationPublication({
  db,
  contexts,
  configuration: {
    ...configuration,
    async completeScoringUpdate(...args: Parameters<typeof configuration.completeScoringUpdate>) {
      const result = await configuration.completeScoringUpdate(...args);
      if (boundary === 'before') {
        process.stdout.write(`publication-boundary:${BSON.EJSON.stringify(args[4].id)}\n`);
        await new Promise(() => {});
      }
      return result;
    },
  },
});
await provider.publishNext(context, operation);
process.stdout.write('publication-boundary\n');
setInterval(() => {}, 1000);
