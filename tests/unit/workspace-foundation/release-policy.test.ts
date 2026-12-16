import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertEnvironmentBinding,
  validateStagedRelease,
} from '../../../scripts/release-policy.mjs';

const staging = {
  environment: 'staging',
  appId: '11111111-1111-4111-8111-111111111111',
  clusterId: '22222222-2222-4222-8222-222222222222',
  slackAppId: 'ASTAGE',
  baseUrl: 'https://stage.example.com',
};
const production = {
  environment: 'production',
  appId: '33333333-3333-4333-8333-333333333333',
  clusterId: '44444444-4444-4444-8444-444444444444',
  slackAppId: 'APROD',
  baseUrl: 'https://prod.example.com',
};
const spec = (target) => ({
  services: [
    {
      envs: Object.entries({
        DEPLOYMENT_ENVIRONMENT: target.environment,
        DATABASE_CLUSTER_ID: target.clusterId,
        SLACK_APP_ID: target.slackAppId,
        F3_NATION_BASE_URL:
          target.environment === 'staging'
            ? 'https://staging.api.f3nation.com'
            : 'https://api.f3nation.com',
      }).map(([key, value]) => ({ key, value })),
    },
  ],
});
test('deployment targets bind environment, cluster, Slack app and F3 Nation App origin and reject shared resources', () => {
  assert.doesNotThrow(() => assertEnvironmentBinding(spec(staging), staging));
  assert.doesNotThrow(() => assertEnvironmentBinding(spec(production), production, staging));
  assert.throws(() => assertEnvironmentBinding(spec(staging), production), /ENVIRONMENT_BINDING/);
  for (const key of ['appId', 'clusterId', 'slackAppId', 'baseUrl']) {
    const shared = { ...production, [key]: staging[key] };
    assert.throws(
      () => assertEnvironmentBinding(spec(shared), shared, staging),
      /ENVIRONMENTS_NOT_SEPARATE/,
    );
  }
  const sameUrl = { ...production, baseUrl: staging.baseUrl + '/' };
  assert.throws(
    () => assertEnvironmentBinding(spec(sameUrl), sameUrl, staging),
    /ENVIRONMENTS_NOT_SEPARATE/,
  );
  const wrong = spec(staging);
  wrong.services[0].envs.find((e) => e.key === 'F3_NATION_BASE_URL').value =
    'https://api.f3nation.com';
  assert.throws(() => assertEnvironmentBinding(wrong, staging), /ENVIRONMENT_BINDING/);
});
test('production accepts only the exact immutable image receipt from a successful trusted staging and main CI run', () => {
  const repository = 'owner/repo';
  const receipt = {
    version: 1,
    target: staging,
    revision: 'a'.repeat(40),
    image: `ghcr.io/owner/repo@sha256:${'b'.repeat(64)}`,
    ciRunId: 10,
    stagingRunId: 20,
  };
  const run = (id, workflow_id, event) => ({
    id,
    workflow_id,
    event,
    conclusion: 'success',
    head_branch: 'main',
    head_sha: receipt.revision,
    head_repository: { full_name: repository },
  });
  const stageRun = run(20, 2, 'workflow_run'),
    ciRun = run(10, 1, 'push');
  const args = { repository, stageWorkflowId: 2, ciWorkflowId: 1, stageRun, ciRun };
  assert.deepEqual(validateStagedRelease(receipt, args), receipt);
  for (const bad of [
    { ...stageRun, conclusion: 'failure' },
    { ...stageRun, event: 'pull_request' },
    { ...stageRun, workflow_id: 99 },
    { ...stageRun, head_repository: { full_name: 'other/repo' } },
  ])
    assert.throws(
      () => validateStagedRelease(receipt, { ...args, stageRun: bad }),
      /STAGING_RELEASE/,
    );
  assert.throws(
    () =>
      validateStagedRelease(receipt, { ...args, ciRun: { ...ciRun, head_sha: 'c'.repeat(40) } }),
    /STAGING_RELEASE/,
  );
  assert.throws(() =>
    validateStagedRelease({ ...receipt, image: 'ghcr.io/owner/repo:latest' }, args),
  );
  assert.throws(() => validateStagedRelease({ ...receipt, target: production }, args));
});
