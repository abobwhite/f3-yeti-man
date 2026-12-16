import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const image = process.argv[2];
if (!image || !/^[a-z0-9][a-z0-9./:_-]+$/.test(image)) throw Error('Provide a local image name.');
const name = `yeti-image-${randomBytes(5).toString('hex')}`;
const mongo = `${name}-mongo`,
  app = `${name}-app`,
  failedApp = `${name}-startup-failure`;
const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const delay = () => new Promise((resolve) => setTimeout(resolve, 500));
try {
  docker('network', 'create', name);
  docker(
    'run',
    '-d',
    '--name',
    mongo,
    '--network',
    name,
    '--network-alias',
    'mongo',
    'mongo:8.0.30@sha256:4a0f30875898413139bec44c73c02a05fed172578de65b644dcdcee143ae7306',
    'mongod',
    '--replSet',
    'rs0',
    '--bind_ip_all',
  );
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      docker(
        'exec',
        mongo,
        'mongosh',
        '--quiet',
        '--eval',
        'try { if(rs.status().myState!==1) quit(1) } catch { rs.initiate({_id:"rs0",members:[{_id:0,host:"mongo:27017"}]}); quit(1) }',
      );
      ready = true;
      break;
    } catch {
      await delay();
    }
  }
  assert.ok(ready, 'isolated database did not become primary');
  docker(
    'run',
    '-d',
    '--name',
    app,
    '--network',
    name,
    '--memory',
    '512m',
    '--memory-swap',
    '512m',
    '--read-only',
    '--tmpfs',
    '/tmp',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '-p',
    '127.0.0.1::3000',
    '-e',
    'MONGODB_URI=mongodb://mongo:27017/?replicaSet=rs0',
    '-e',
    'MONGODB_DATABASE=image_smoke',
    '-e',
    'SLACK_SIGNING_SECRET=synthetic-image-test',
    '-e',
    'SLACK_CLIENT_ID=synthetic',
    '-e',
    'SLACK_CLIENT_SECRET=synthetic',
    '-e',
    'SLACK_APP_ID=AIMAGE',
    '-e',
    `TOKEN_ENCRYPTION_KEYS_JSON=${JSON.stringify({ current: 'image', keys: { image: Buffer.alloc(32, 7).toString('base64') } })}`,
    image,
  );
  const port = docker('port', app, '3000/tcp').split(':').at(-1);
  assert.match(port, /^\d+$/);
  const base = `http://127.0.0.1:${port}`;
  let response;
  for (let i = 0; i < 60; i++) {
    try {
      response = await fetch(`${base}/health/ready`, { signal: AbortSignal.timeout(2000) });
      if (response.ok) break;
    } catch {}
    await delay();
  }
  assert.equal(response?.status, 200, 'container readiness failed');
  assert.equal((await response.json()).status, 'ready');
  assert.equal((await fetch(`${base}/health/live`)).status, 200);
  assert.equal(
    (await fetch(`${base}/slack/events`, { method: 'POST', body: 'untrusted' })).status,
    401,
  );
  docker(
    'exec',
    app,
    'node',
    '--input-type=module',
    '-e',
    "import assert from 'node:assert/strict';import{existsSync}from'node:fs';assert.notEqual(process.getuid(),0);for(const p of ['/app/src','/app/tests','/app/.env','/app/node_modules/typescript','/app/node_modules/mongodb-memory-server'])assert.equal(existsSync(p),false,p)",
  );
  console.log(
    'Staging-sized runtime idle memory: ' +
      docker('stats', '--no-stream', '--format', '{{.MemUsage}}', app),
  );
  docker('stop', '--time', '30', app);
  assert.equal(
    docker('inspect', '--format', '{{.State.ExitCode}}', app),
    '0',
    'graceful shutdown failed',
  );
  const syntheticEnvironment = JSON.parse(
    docker('inspect', '--format', '{{json .Config.Env}}', app),
  ).flatMap((value) => ['-e', value]);
  const startupProbe = `
    import {createServer} from 'node:http';
    const occupied=createServer();
    await new Promise(resolve=>occupied.listen(3000,'0.0.0.0',resolve));
    try { await import('./dist/app.js'); } finally { await new Promise(resolve=>occupied.close(resolve)); }
    console.log('STARTUP_FAILURE_CLEANED');
  `;
  let failedCleanly = false;
  try {
    execFileSync(
      'docker',
      [
        'run',
        '--name',
        failedApp,
        '--network',
        name,
        ...syntheticEnvironment,
        image,
        'node',
        '--input-type=module',
        '-e',
        startupProbe,
      ],
      { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch (error) {
    assert.equal(error.status, 1, 'failed startup must exit rather than retain MongoDB handles');
    assert.match(error.stdout, /STARTUP_FAILURE_CLEANED/);
    failedCleanly = true;
  }
  assert.ok(failedCleanly, 'occupied-port startup must fail safely');
  console.log('Occupied-port startup failed safely and exited without open database handles.');
  // Synthetic round-trip only: never accept a URI, dump or database from the operator.
  docker(
    'exec',
    mongo,
    'mongosh',
    '--quiet',
    '--eval',
    `
    const d=db.getSiblingDB('image_smoke');
    d.recoveryFixtures.insertMany([{_id:'one',teamId:'TONE',regionId:'one',locked:true,points:40},{_id:'two',teamId:'TTWO',regionId:'two',archived:true,revision:2}]);
    d.recoveryFixtures.createIndex({teamId:1,regionId:1},{unique:true});
  `,
  );
  docker(
    'exec',
    mongo,
    'mongodump',
    '--quiet',
    '--db',
    'image_smoke',
    '--archive=/tmp/isolated-backup.archive',
  );
  docker(
    'exec',
    mongo,
    'mongorestore',
    '--quiet',
    '--archive=/tmp/isolated-backup.archive',
    '--nsFrom=image_smoke.*',
    '--nsTo=restored_smoke.*',
  );
  docker(
    'exec',
    mongo,
    'mongosh',
    '--quiet',
    '--eval',
    `
    const source=db.getSiblingDB('image_smoke'), restored=db.getSiblingDB('restored_smoke');
    for(const name of source.getCollectionNames()) {
      const a=source.getCollection(name), b=restored.getCollection(name);
      if(EJSON.stringify(a.find().sort({_id:1}).toArray())!==EJSON.stringify(b.find().sort({_id:1}).toArray())) throw Error('RESTORE_CONTENT');
      const ordered=c=>c.getIndexes().sort((x,y)=>x.name.localeCompare(y.name));
      if(EJSON.stringify(ordered(a))!==EJSON.stringify(ordered(b))) throw Error('RESTORE_INDEX '+name+' '+EJSON.stringify(ordered(a))+' '+EJSON.stringify(ordered(b)));
    }
    if(restored.recoveryFixtures.countDocuments({teamId:'TONE',regionId:'one'})!==1) throw Error('RESTORE_TENANT');
    const session=db.getMongo().startSession(), transactional=session.getDatabase('restored_smoke');
    session.startTransaction(); transactional.recoveryFixtures.updateOne({_id:'one'},{$set:{points:0}}); session.abortTransaction(); session.endSession();
    if(restored.recoveryFixtures.findOne({_id:'one'}).points!==40) throw Error('RESTORE_TRANSACTION');
  `,
  );
  console.log(
    'Synthetic mongodump/mongorestore round-trip preserved all collections, indexes, tenant markers and transaction rollback. Managed-provider recovery acceptance remains separate.',
  );
  console.log(
    'Isolated container: readiness, unsigned ingress, non-root runtime, production-only dependencies and graceful SIGTERM passed.',
  );
} finally {
  for (const resource of [failedApp, app, mongo]) {
    try {
      docker('rm', '-f', resource);
    } catch {}
  }
  try {
    docker('network', 'rm', name);
  } catch {}
}
