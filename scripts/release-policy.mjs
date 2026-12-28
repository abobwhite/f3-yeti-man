import { z } from 'zod';
export const deploymentTargetSchema = z.object({
  environment: z.enum(['staging', 'production']),
  appId: z.uuid().transform((value) => value.toLowerCase()),
  clusterId: z.uuid().transform((value) => value.toLowerCase()),
  slackAppId: z.string().regex(/^A[A-Z0-9]+$/),
  baseUrl: z
    .url()
    .refine((value) => {
      const u = new URL(value);
      return (
        u.protocol === 'https:' &&
        !u.username &&
        !u.password &&
        u.pathname === '/' &&
        !u.search &&
        !u.hash
      );
    }, 'HTTPS origin required')
    .transform((value) => new URL(value).origin),
});
const origins = {
  staging: 'https://staging.api.f3nation.com',
  production: 'https://api.f3nation.com',
};
export function assertEnvironmentBinding(spec, rawTarget, peer) {
  const target = deploymentTargetSchema.parse(rawTarget);
  if (peer) {
    const other = deploymentTargetSchema.parse(peer);
    if (
      target.environment === other.environment ||
      ['appId', 'clusterId', 'slackAppId', 'baseUrl'].some((key) => target[key] === other[key])
    )
      throw Error('ENVIRONMENTS_NOT_SEPARATE');
  }
  const env = Object.fromEntries(
    [...(spec.envs ?? []), ...(spec.services?.[0]?.envs ?? [])].map((item) => [
      item.key,
      item.value,
    ]),
  );
  if (
    env.DEPLOYMENT_ENVIRONMENT !== target.environment ||
    env.DATABASE_CLUSTER_ID !== target.clusterId ||
    env.SLACK_APP_ID !== target.slackAppId ||
    env.F3_NATION_BASE_URL !== origins[target.environment]
  )
    throw Error('ENVIRONMENT_BINDING_MISMATCH');
  return target;
}
export const stagedReleaseSchema = z.object({
  version: z.literal(1),
  target: deploymentTargetSchema.refine((target) => target.environment === 'staging'),
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  image: z.string().regex(/^ghcr\.io\/[a-z0-9-]+\/[a-z0-9._-]+@sha256:[a-f0-9]{64}$/),
  ciRunId: z.number().int().positive(),
  stagingRunId: z.number().int().positive(),
});
const runSchema = z.object({
  id: z.number().int(),
  workflow_id: z.number().int(),
  event: z.string(),
  conclusion: z.string(),
  head_branch: z.string(),
  head_sha: z.string(),
  head_repository: z.object({ full_name: z.string() }),
});
export function validateStagedRelease(raw, options) {
  const receipt = stagedReleaseSchema.parse(raw);
  validateReleaseProvenance(receipt, options);
  return receipt;
}

export function validateReleaseProvenance(receipt, options, imageRepository = options.repository) {
  const stage = runSchema.parse(options.stageRun),
    ci = runSchema.parse(options.ciRun);
  if (
    stage.id !== receipt.stagingRunId ||
    stage.workflow_id !== options.stageWorkflowId ||
    stage.event !== 'workflow_run' ||
    ci.id !== receipt.ciRunId ||
    ci.workflow_id !== options.ciWorkflowId ||
    ci.event !== 'push' ||
    ci.head_sha !== receipt.revision ||
    [stage, ci].some(
      (run) =>
        run.conclusion !== 'success' ||
        run.head_branch !== 'main' ||
        run.head_repository.full_name !== options.repository,
    ) ||
    !receipt.image.startsWith(`ghcr.io/${imageRepository}@`)
  )
    throw Error('STAGING_RELEASE_NOT_VERIFIED');
}
