import assert from 'node:assert/strict';
import test from 'node:test';
import {
  promoteCheckedImage,
  promotionPlan,
  verifyDeployedRevision,
} from '../../../scripts/promotion.mjs';

const sha = 'a'.repeat(40),
  digest = `sha256:${'b'.repeat(64)}`;
const spec = {
  name: 'yeti',
  services: [
    {
      name: 'web',
      image: {
        registry_type: 'GHCR',
        registry: 'owner',
        repository: 'repo',
        digest: `sha256:${'c'.repeat(64)}`,
        deploy_on_push: { enabled: false },
      },
      envs: [{ key: 'SECRET', value: 'encrypted', type: 'SECRET' }],
    },
  ],
};
test('promotion only changes the exact checked image and revision while preserving configured secrets', () => {
  const before = structuredClone(spec);
  const plan = promotionPlan(spec, `ghcr.io/owner/repo@${digest}`, sha, sha);
  assert.deepEqual(spec, before);
  assert.equal(plan.services[0].image.digest, digest);
  assert.equal(plan.services[0].envs[0].value, 'encrypted');
  assert.deepEqual(plan.services[0].envs[1], {
    key: 'APP_REVISION',
    value: sha,
    scope: 'RUN_TIME',
  });
  assert.throws(
    () => promotionPlan(spec, `ghcr.io/owner/repo@${digest}`, sha, 'c'.repeat(40)),
    /STALE/,
  );
  assert.throws(() => promotionPlan(spec, 'ghcr.io/owner/repo:latest', sha, sha), /IMAGE/);
  assert.throws(() => promotionPlan(spec, `ghcr.io/other/repo@${digest}`, sha, sha), /IMAGE/);
  assert.throws(
    () =>
      promotionPlan(
        { ...spec, services: [{ ...spec.services[0], github: { repo: 'owner/repo' } }] },
        `ghcr.io/owner/repo@${digest}`,
        sha,
        sha,
      ),
    /SOURCE/,
  );
  assert.throws(
    () =>
      promotionPlan(
        {
          ...spec,
          services: [
            {
              ...spec.services[0],
              image: { ...spec.services[0].image, deploy_on_push: { enabled: true } },
            },
          ],
        },
        `ghcr.io/owner/repo@${digest}`,
        sha,
        sha,
      ),
    /SOURCE/,
  );
});
test('deployment verification requires ready and the exact checked revision', () => {
  assert.doesNotThrow(() => verifyDeployedRevision({ status: 'ready', revision: sha }, sha));
  for (const value of [
    { status: 'ready', revision: 'c'.repeat(40) },
    { status: 'unavailable', revision: sha },
    {},
  ])
    assert.throws(() => verifyDeployedRevision(value, sha), /READINESS/);
});

test('promotion waits for the exact deployment, verifies readiness and records application-only rollback identity', async () => {
  let writes = 0,
    checks = 0;
  let current = { spec: structuredClone(spec), active_deployment: { id: 'old' } };
  const provider = {
    async get() {
      return current;
    },
    async update(next) {
      writes++;
      current = { ...current, spec: next };
      return { in_progress_deployment: { id: 'new' } };
    },
    async status() {
      checks++;
      if (checks === 1) return { phase: 'DEPLOYING' };
      current.active_deployment = { id: 'new' };
      return { phase: 'ACTIVE' };
    },
  };
  const result = await promoteCheckedImage({
    provider,
    checkedRevision: async () => sha,
    readHealth: async () => ({ status: 'ready', revision: sha }),
    image: `ghcr.io/owner/repo@${digest}`,
    revision: sha,
    wait: async () => {},
  });
  assert.deepEqual(result, {
    revision: sha,
    digest,
    deploymentId: 'new',
    previousDeploymentId: 'old',
  });
  assert.equal(writes, 1);
  assert.equal(checks, 2);
});

test('uncertain updates are not retried; pending, failed, timed-out and replaced deployments fail closed', async () => {
  for (const failure of [
    'busy',
    'stale',
    'unknown',
    'missing-id',
    'failed',
    'timeout',
    'replaced',
    'unready',
  ]) {
    let writes = 0,
      clock = 0,
      applied = false;
    const provider = {
      async get() {
        return {
          spec: applied ? promotionPlan(spec, `ghcr.io/owner/repo@${digest}`, sha, sha) : spec,
          active_deployment: { id: failure === 'replaced' ? 'other' : 'new' },
          ...(failure === 'busy' ? { in_progress_deployment: { id: 'busy' } } : {}),
        };
      },
      async update() {
        writes++;
        applied = true;
        if (failure === 'unknown') throw Error('UNCERTAIN');
        return failure === 'missing-id' ? {} : { in_progress_deployment: { id: 'new' } };
      },
      async status() {
        return {
          phase: failure === 'failed' ? 'ERROR' : failure === 'timeout' ? 'DEPLOYING' : 'ACTIVE',
        };
      },
    };
    await assert.rejects(
      promoteCheckedImage({
        provider,
        checkedRevision: async () => (failure === 'stale' ? 'c'.repeat(40) : sha),
        readHealth: async () => ({
          status: failure === 'unready' ? 'unavailable' : 'ready',
          revision: sha,
        }),
        image: `ghcr.io/owner/repo@${digest}`,
        revision: sha,
        now: () => clock,
        wait: async () => {
          clock += 10;
        },
        timeoutMs: 10,
      }),
    );
    assert.equal(writes, ['busy', 'stale'].includes(failure) ? 0 : 1);
  }
});

test('repeating an already-active staged image verifies health without issuing another provider update', async () => {
  let writes = 0;
  const current = {
    spec: promotionPlan(spec, `ghcr.io/owner/repo@${digest}`, sha, sha),
    active_deployment: { id: 'existing' },
  };
  const result = await promoteCheckedImage({
    provider: {
      get: async () => current,
      update: async () => {
        writes++;
        throw Error('must not update');
      },
      status: async () => {
        throw Error('must not poll');
      },
    },
    checkedRevision: async () => sha,
    readHealth: async () => ({ status: 'ready', revision: sha }),
    image: `ghcr.io/owner/repo@${digest}`,
    revision: sha,
  });
  assert.equal(writes, 0);
  assert.equal(result.deploymentId, 'existing');
  assert.equal(result.alreadyActive, true);
  await assert.rejects(
    promoteCheckedImage({
      provider: { get: async () => current },
      checkedRevision: async () => sha,
      readHealth: async () => ({ status: 'unavailable', revision: sha }),
      image: `ghcr.io/owner/repo@${digest}`,
      revision: sha,
    }),
    /READINESS/,
  );
});
