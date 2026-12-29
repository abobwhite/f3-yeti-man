import { z } from 'zod';
import { verifyDeployedRevision } from './promotion.mjs';
import { validateReleaseProvenance } from './release-policy.mjs';

const hostname = z.string().regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/);
const environment = z.enum(['staging', 'production']);
export const dropletTarget = z.object({
  environment,
  hostname,
  hostId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
  slackAppId: z.string().regex(/^A[A-Z0-9]+$/),
});
const release = {
  revision: z.string().regex(/^[a-f0-9]{40}$/),
  image: z.string().regex(/^ghcr\.io\/abobwhite\/f3-yeti-man-releases@sha256:[a-f0-9]{64}$/),
};
export const dropletReceipt = z.object({
  version: z.literal(1),
  target: dropletTarget.extend({ environment: z.literal('staging') }),
  ...release,
  ciRunId: z.number().int().positive(),
  stagingRunId: z.number().int().positive(),
});

export async function verifyDropletPromotion(raw, target, runId, options, readHealth) {
  const receipt = dropletReceipt.parse(raw);
  if (
    target.environment !== 'production' ||
    receipt.stagingRunId !== runId ||
    ['hostname', 'hostId', 'slackAppId'].some((key) => target[key] === receipt.target[key])
  )
    throw Error('DROPLET_PROMOTION_TARGET_MISMATCH');
  validateReleaseProvenance(receipt, options, 'abobwhite/f3-yeti-man-releases');
  verifyDeployedRevision(await readHealth(receipt.target.hostname), receipt.revision);
  return receipt;
}

export function dropletCommand(target, image, revision) {
  const parsed = dropletTarget.parse(target);
  const artifact = z.object(release).parse({ image, revision });
  return [
    'sudo',
    '-n',
    '/opt/f3-yeti-man/deploy.sh',
    parsed.environment,
    parsed.hostId,
    parsed.hostname,
    parsed.slackAppId,
    artifact.image,
    artifact.revision,
  ].join(' ');
}
