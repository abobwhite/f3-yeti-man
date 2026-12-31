import { z } from 'zod';

export const defaultChallengeThreshold = 40;
export const challengeThresholdSchema = z.number().int().positive().safe();

export function parseChallengeThreshold(value: string): number {
  const threshold = challengeThresholdSchema.safeParse(Number(value.trim()));
  if (!/^\d+$/.test(value.trim()) || !threshold.success)
    throw new Error('Enter a positive whole number of points to complete the challenge.');
  return threshold.data;
}
