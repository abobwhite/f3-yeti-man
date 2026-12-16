/** Pure deployment plan. Never allow a moving tag, another repository or a second autodeploy path. */
export function promotionPlan(spec, image, revision, checkedRevision) {
  if (!/^[a-f0-9]{40}$/.test(revision) || checkedRevision !== revision)
    throw Error('STALE_CHECKED_REVISION');
  const match = /^ghcr\.io\/([a-z0-9-]+)\/([a-z0-9._-]+)@(sha256:[a-f0-9]{64})$/.exec(image);
  const web = spec.services?.[0];
  if (
    !match ||
    web?.image?.registry_type !== 'GHCR' ||
    web.image.registry !== match[1] ||
    web.image.repository !== match[2]
  )
    throw Error('IMAGE_IDENTITY_INVALID');
  if (
    spec.services.length !== 1 ||
    spec.workers?.length ||
    spec.jobs?.length ||
    spec.functions?.length ||
    spec.static_sites?.length ||
    web.github ||
    web.git ||
    web.gitlab ||
    web.bitbucket ||
    web.image.deploy_on_push?.enabled
  )
    throw Error('UNCHECKED_DEPLOY_SOURCE');
  const result = structuredClone(spec);
  const service = result.services[0];
  delete service.image.tag;
  service.image.digest = match[3];
  service.image.deploy_on_push = { enabled: false };
  service.envs = (service.envs ?? []).filter((item) => item.key !== 'APP_REVISION');
  service.envs.push({ key: 'APP_REVISION', value: revision, scope: 'RUN_TIME' });
  return result;
}
export function verifyDeployedRevision(health, revision) {
  if (health?.status !== 'ready' || health.revision !== revision)
    throw Error('READINESS_REVISION_MISMATCH');
}

/** Provider orchestration is injected so promotion failures are tested without cloud credentials. */
export async function promoteCheckedImage({
  provider,
  checkedRevision,
  readHealth,
  image,
  revision,
  now = Date.now,
  wait = () => new Promise((resolve) => setTimeout(resolve, 2000)),
  timeoutMs = 600000,
}) {
  const before = await provider.get();
  if (before.in_progress_deployment) throw Error('DEPLOYMENT_ALREADY_IN_PROGRESS');
  const spec = promotionPlan(before.spec, image, revision, await checkedRevision());
  if (
    before.active_deployment?.id &&
    before.spec.services[0].image.digest === image.split('@')[1] &&
    before.spec.services[0].envs?.some(
      (item) => item.key === 'APP_REVISION' && item.value === revision,
    )
  ) {
    verifyDeployedRevision(await readHealth(), revision);
    return {
      revision,
      digest: image.split('@')[1],
      deploymentId: before.active_deployment.id,
      previousDeploymentId: before.active_deployment.id,
      alreadyActive: true,
    };
  }
  const updated = await provider.update(spec);
  const deploymentId = updated.in_progress_deployment?.id;
  if (!deploymentId) throw Error('DEPLOYMENT_ID_NOT_CONFIRMED_CHECK_PROVIDER');
  const until = now() + timeoutMs;
  let active = false;
  while (now() < until) {
    const deployment = await provider.status(deploymentId);
    if (deployment.phase === 'ACTIVE') {
      active = true;
      break;
    }
    if (['ERROR', 'CANCELED', 'SUPERSEDED'].includes(deployment.phase))
      throw Error('DEPLOYMENT_NOT_ACTIVE_REVIEW_ROLLBACK');
    await wait();
  }
  if (!active) throw Error('DEPLOYMENT_TIMEOUT_REVIEW_PROVIDER');
  const after = await provider.get();
  if (
    after.active_deployment?.id !== deploymentId ||
    after.spec.services[0].image.digest !== image.split('@')[1]
  )
    throw Error('DEPLOYMENT_IDENTITY_CHANGED');
  verifyDeployedRevision(await readHealth(), revision);
  return {
    revision,
    digest: image.split('@')[1],
    deploymentId,
    previousDeploymentId: before.active_deployment?.id ?? null,
  };
}
