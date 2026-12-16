import { readFile, writeFile } from 'node:fs/promises';
import { promoteCheckedImage, verifyDeployedRevision } from './promotion.mjs';
import {
  assertEnvironmentBinding,
  deploymentTargetSchema,
  stagedReleaseSchema,
  validateStagedRelease,
} from './release-policy.mjs';

const {
  GITHUB_REPOSITORY: repository,
  GH_TOKEN: githubToken,
  DIGITALOCEAN_TOKEN: token,
} = process.env;
const parsedTarget = deploymentTargetSchema.safeParse({
  environment: process.env.DEPLOYMENT_ENVIRONMENT,
  appId: process.env.DIGITALOCEAN_APP_ID,
  clusterId: process.env.DATABASE_CLUSTER_ID,
  slackAppId: process.env.SLACK_APP_ID,
  baseUrl: process.env.APP_BASE_URL,
});
if (
  !parsedTarget.success ||
  !/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repository ?? '') ||
  !token ||
  !githubToken
)
  throw Error('DEPLOYMENT_CONFIGURATION_REQUIRED');
const target = parsedTarget.data;
let image, revision, receipt;
if (target.environment === 'staging') {
  image = (await readFile(process.argv[2], 'utf8')).trim();
  revision = process.env.CHECKED_SHA;
  if (
    !/^[a-f0-9]{40}$/.test(revision ?? '') ||
    ![process.env.CI_RUN_ID, process.env.GITHUB_RUN_ID].every(
      (value) => /^[1-9]\d*$/.test(value ?? '') && Number.isSafeInteger(Number(value)),
    ) ||
    !process.env.RELEASE_RECEIPT_PATH
  )
    throw Error('STAGING_RELEASE_CONFIGURATION_REQUIRED');
} else {
  receipt = stagedReleaseSchema.parse(JSON.parse(await readFile(process.argv[2], 'utf8')));
  if (String(receipt.stagingRunId) !== process.env.STAGING_RUN_ID)
    throw Error('STAGING_RELEASE_RUN_MISMATCH');
  image = receipt.image;
  revision = receipt.revision;
}
async function request(url, bearer, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20000),
    redirect: 'error',
  });
  if (!response.ok) throw Error(`DEPLOYMENT_API_HTTP_${response.status}`);
  return response.json();
}
const github = (path) => request(`https://api.github.com/repos/${repository}/${path}`, githubToken);
async function health(origin) {
  const response = await fetch(new URL('/health/ready', origin), {
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) throw Error('READINESS_FAILED_REVIEW_ROLLBACK');
  return response.json();
}
const doUrl = `https://api.digitalocean.com/v2/apps/${target.appId}`;
const result = await promoteCheckedImage({
  image,
  revision,
  provider: {
    async get() {
      const { app } = await request(doUrl, token);
      if (app.id !== target.appId) throw Error('DEPLOYMENT_APP_ID_MISMATCH');
      assertEnvironmentBinding(app.spec, target, receipt?.target);
      return app;
    },
    async update(spec) {
      return (await request(doUrl, token, { method: 'PUT', body: JSON.stringify({ spec }) })).app;
    },
    async status(id) {
      return (await request(`${doUrl}/deployments/${id}`, token)).deployment;
    },
  },
  async checkedRevision() {
    if (target.environment === 'staging') return (await github('commits/main')).sha;
    const [stageRun, ciRun, stageWorkflow, ciWorkflow] = await Promise.all([
      github(`actions/runs/${receipt.stagingRunId}`),
      github(`actions/runs/${receipt.ciRunId}`),
      github('actions/workflows/image.yml'),
      github('actions/workflows/ci.yml'),
    ]);
    validateStagedRelease(receipt, {
      repository,
      stageRun,
      ciRun,
      stageWorkflowId: stageWorkflow.id,
      ciWorkflowId: ciWorkflow.id,
    });
    verifyDeployedRevision(await health(receipt.target.baseUrl), revision);
    return revision;
  },
  readHealth: () => health(target.baseUrl),
});
if (target.environment === 'staging') {
  const staged = {
    version: 1,
    target,
    revision,
    image,
    ciRunId: Number(process.env.CI_RUN_ID),
    stagingRunId: Number(process.env.GITHUB_RUN_ID),
  };
  await writeFile(
    process.env.RELEASE_RECEIPT_PATH,
    JSON.stringify(stagedReleaseSchema.parse(staged)) + '\n',
  );
}
console.log(JSON.stringify({ ...result, environment: target.environment, appId: target.appId }));
