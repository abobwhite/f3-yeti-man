/** Public health contains only a deployment revision and coarse state, never tenant/job data. */
export function createRuntimeHealth(
  probe: () => Promise<unknown>,
  rawRevision?: string,
  timeoutMs = 1500,
) {
  const revision = /^[a-f0-9]{40}$/.test(rawRevision ?? '')
    ? (rawRevision ?? 'development')
    : 'development';
  let started = false;
  let draining = false;
  return {
    revision,
    started() {
      started = true;
    },
    drain() {
      draining = true;
    },
    get draining() {
      return draining;
    },
    async readiness() {
      if (draining || !started) return { status: draining ? 'draining' : 'starting', revision };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          probe(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('HEALTH_TIMEOUT')), timeoutMs);
          }),
        ]);
        return { status: draining ? 'draining' : 'ready', revision };
      } catch {
        return { status: draining ? 'draining' : 'unavailable', revision };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

/** Cleanup must finish even when one component never started or fails to stop. */
export async function drainAndClose(
  tasks: readonly (Promise<unknown> | undefined)[],
  close: () => Promise<void>,
) {
  const outcomes = await Promise.allSettled(tasks);
  await close();
  if (outcomes.some((outcome) => outcome.status === 'rejected')) throw Error('SHUTDOWN_FAILED');
}
