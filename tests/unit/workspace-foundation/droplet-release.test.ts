import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dropletCommand,
  dropletReceipt,
  verifyDropletPromotion,
} from '../../../scripts/droplet-release-policy.mjs';

const revision = 'a'.repeat(40);
const image = `ghcr.io/abobwhite/f3-yeti-man-releases@sha256:${'b'.repeat(64)}`;
const repository = 'abobwhite/f3-yeti-man';
const staging = {
  environment: 'staging',
  hostname: 'staging.example.com',
  hostId: 'staging-nyc3',
  slackAppId: 'ASTAGING',
};
const production = {
  environment: 'production',
  hostname: 'production.example.com',
  hostId: 'production-nyc3',
  slackAppId: 'APRODUCTION',
};
const receipt = dropletReceipt.parse({
  version: 1,
  target: staging,
  revision,
  image,
  ciRunId: 10,
  stagingRunId: 20,
});
const run = {
  head_branch: 'main',
  head_sha: revision,
  conclusion: 'success',
  head_repository: { full_name: repository },
};
const provenance = {
  repository,
  stageWorkflowId: 1,
  ciWorkflowId: 2,
  stageRun: { ...run, id: 20, event: 'workflow_run', workflow_id: 1 },
  ciRun: { ...run, id: 10, event: 'push', workflow_id: 2 },
};

test('Droplet promotion accepts the same verified staging digest and rejects reused host bindings', async () => {
  let probes = 0;
  const health = async (host: string) => {
    assert.equal(host, staging.hostname);
    probes++;
    return { status: 'ready', revision };
  };
  assert.deepEqual(
    await verifyDropletPromotion(receipt, production, 20, provenance, health),
    receipt,
  );
  for (const key of ['hostname', 'hostId', 'slackAppId'] as const)
    await assert.rejects(
      verifyDropletPromotion(
        receipt,
        { ...production, [key]: staging[key] },
        20,
        provenance,
        health,
      ),
      /TARGET_MISMATCH/,
    );
  await assert.rejects(
    verifyDropletPromotion(receipt, production, 21, provenance, health),
    /TARGET_MISMATCH/,
  );
  await assert.rejects(
    verifyDropletPromotion(
      receipt,
      production,
      20,
      { ...provenance, ciRun: { ...provenance.ciRun, event: 'pull_request' } },
      health,
    ),
    /NOT_VERIFIED/,
  );
  assert.equal(probes, 1);
  await assert.rejects(
    verifyDropletPromotion(receipt, production, 20, provenance, async () => ({
      status: 'ready',
      revision: 'c'.repeat(40),
    })),
    /READINESS_REVISION_MISMATCH/,
  );
});

test('remote deploy arguments only accept the repository digest and safe identifiers', () => {
  assert.equal(
    dropletCommand(staging, image, revision),
    `sudo -n /opt/f3-yeti-man/deploy.sh staging staging-nyc3 staging.example.com ASTAGING ${image} ${revision}`,
  );
  for (const unsafe of [
    'ghcr.io/abobwhite/f3-yeti-man-releases:latest',
    image.replace('f3-yeti-man-releases', 'f3-yeti-man'),
    image.replace('f3-yeti-man-releases', 'f3-yeti-man-private'),
    image.replace('abobwhite', 'other'),
    `${image}; id`,
  ])
    assert.throws(() => dropletCommand(staging, unsafe, revision));
  assert.throws(() =>
    dropletCommand({ ...staging, hostname: 'staging.example.com; id' }, image, revision),
  );
});
