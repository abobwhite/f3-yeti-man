import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  dropletCommand,
  dropletReceipt,
  dropletTarget,
  verifyDropletPromotion,
} from './droplet-release-policy.mjs';
import { verifyDeployedRevision } from './promotion.mjs';

const env = process.env;
const target = dropletTarget.parse({
  environment: env.DEPLOYMENT_ENVIRONMENT,
  hostname: env.DROPLET_HOSTNAME,
  hostId: env.DROPLET_HOST_ID,
  slackAppId: env.SLACK_APP_ID,
});
const repository = 'abobwhite/f3-yeti-man';
if (
  env.GITHUB_REPOSITORY !== repository ||
  !env.GH_TOKEN ||
  !env.DROPLET_SSH_KEY ||
  !env.DROPLET_KNOWN_HOSTS
)
  throw Error('DROPLET_DEPLOYMENT_CONFIGURATION_REQUIRED');
const user = z
  .string()
  .regex(/^[a-z_][a-z0-9_-]{0,31}$/)
  .parse(env.DROPLET_SSH_USER);
const runNumber = (value) =>
  z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.number().int().positive())
    .parse(value);
async function github(path) {
  const response = await fetch(`https://api.github.com/repos/${repository}/${path}`, {
    headers: { Authorization: `Bearer ${env.GH_TOKEN}` },
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error('GITHUB_RELEASE_LOOKUP_FAILED');
  return response.json();
}
async function health(hostname) {
  const response = await fetch(`https://${hostname}/health/ready`, {
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw Error('DROPLET_READINESS_FAILED');
  return response.json();
}
let artifact;
if (target.environment === 'staging') {
  artifact = dropletReceipt.parse({
    version: 1,
    target,
    image: (await readFile(process.argv[2], 'utf8')).trim(),
    revision: env.CHECKED_SHA,
    ciRunId: runNumber(env.CI_RUN_ID),
    stagingRunId: runNumber(env.GITHUB_RUN_ID),
  });
  if (!env.RELEASE_RECEIPT_PATH || (await github('commits/main')).sha !== artifact.revision)
    throw Error('STALE_CHECKED_REVISION');
} else {
  const receipt = dropletReceipt.parse(JSON.parse(await readFile(process.argv[2], 'utf8')));
  const runId = runNumber(env.STAGING_RUN_ID);
  const [stageRun, ciRun, stageWorkflow, ciWorkflow] = await Promise.all([
    github(`actions/runs/${runId}`),
    github(`actions/runs/${receipt.ciRunId}`),
    github('actions/workflows/image.yml'),
    github('actions/workflows/ci.yml'),
  ]);
  artifact = await verifyDropletPromotion(
    receipt,
    target,
    runId,
    {
      repository,
      stageRun,
      ciRun,
      stageWorkflowId: stageWorkflow.id,
      ciWorkflowId: ciWorkflow.id,
    },
    health,
  );
}

const temporary = await mkdtemp(join(tmpdir(), 'yeti-droplet-'));
try {
  const key = join(temporary, 'deploy-key');
  const knownHosts = join(temporary, 'known-hosts');
  await writeFile(key, `${env.DROPLET_SSH_KEY.trim()}\n`, { mode: 0o600 });
  await writeFile(knownHosts, `${env.DROPLET_KNOWN_HOSTS.trim()}\n`, { mode: 0o600 });
  const command = dropletCommand(target, artifact.image, artifact.revision);
  let stdout;
  try {
    ({ stdout } = await promisify(execFile)(
      'ssh',
      [
        '-T',
        '-i',
        key,
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        `UserKnownHostsFile=${knownHosts}`,
        '-o',
        'GlobalKnownHostsFile=/dev/null',
        '-o',
        'ConnectTimeout=10',
        '-l',
        user,
        target.hostname,
        command,
      ],
      { timeout: 600000 },
    ));
  } catch {
    throw Error('DROPLET_DEPLOY_FAILED_CHECK_HOST_STATUS');
  }
  if (stdout.trim() !== artifact.revision) throw Error('DROPLET_DEPLOYMENT_REVISION_UNKNOWN');
  verifyDeployedRevision(await health(target.hostname), artifact.revision);
  if (target.environment === 'staging')
    await writeFile(env.RELEASE_RECEIPT_PATH, `${JSON.stringify(artifact)}\n`);
  console.log(JSON.stringify({ target, revision: artifact.revision, image: artifact.image }));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
