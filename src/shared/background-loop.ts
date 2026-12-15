/** One poll at a time; stopping cancels new claims and drains the current handler. */
export function createBackgroundLoop(run: () => Promise<unknown>, onError: () => void) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | undefined;
  return {
    start(intervalMs = 1000) {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        try {
          running = run()
            .then(() => {}, onError)
            .finally(() => {
              running = undefined;
            });
        } catch {
          onError();
        }
      }, intervalMs);
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = undefined;
      await running;
    },
  };
}
