import { MongoClient } from 'mongodb';
import { createScoringPreviewProvider } from '../../src/modules/entry-ledger/scoring-preview.ts';
import { createScoringRecalculations } from '../../src/modules/entry-ledger/scoring-recalculations.ts';
import { createConfigurationProvider } from '../../src/modules/workspace-foundation/configuration.ts';
import { createWorkspaceContextProvider } from '../../src/modules/workspace-foundation/context.ts';
import { fixtureDirectoryFromAudit } from './f3-directory.ts';

const [uri, database, operation] = process.argv.slice(2);
if (!uri || !database?.startsWith('f3_yeti_test_') || !operation)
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
const previews = createScoringPreviewProvider({ db, contexts, configuration });
const provider = createScoringRecalculations({ db, contexts, configuration, previews });
await provider.stageNext(context, operation, 2);
await provider.stageNext(context, operation, 2);
process.stdout.write('checkpoints-committed\n');
setInterval(() => {}, 1000);
