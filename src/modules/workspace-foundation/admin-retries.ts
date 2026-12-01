export type AdminCommitLimits = { maxAttempts: number; deadline: number };

export function assertAdminAttempt(
  attempt: number,
  limits: AdminCommitLimits | undefined,
  now: number,
) {
  if (limits && (attempt > limits.maxAttempts || now >= limits.deadline))
    throw new Error('ADMIN_TRANSACTION_RETRY_EXHAUSTED');
}

/** Pause before the retried transaction's first write, so no new locks are held while waiting. */
export function adminRetryDelay(
  attempt: number,
  limits: AdminCommitLimits | undefined,
  now: number,
) {
  assertAdminAttempt(attempt, limits, now);
  if (!limits || attempt === 1) return 0;
  return Math.min(1000, 500 * 2 ** (attempt - 2), limits.deadline - now);
}
