import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeHealth } from '../../../src/modules/workspace-foundation/lifecycle.ts';
import { createBackgroundLoop } from '../../../src/shared/background-loop.ts';

test('readiness requires startup and database health, hides private failures and stops on drain', async () => {
  let fail = false;
  const health = createRuntimeHealth(async () => {
    if (fail) throw Error('secret database URI');
  }, 'a'.repeat(40));
  assert.equal((await health.readiness()).status, 'starting');
  health.started();
  assert.equal((await health.readiness()).status, 'ready');
  fail = true;
  assert.deepEqual(await health.readiness(), { status: 'unavailable', revision: 'a'.repeat(40) });
  health.drain();
  health.started();
  assert.equal((await health.readiness()).status, 'draining');
  assert.equal(createRuntimeHealth(async () => {}, 'secret').revision, 'development');
});

test('readiness bounds hung probes and rejects a result that races shutdown', async () => {
  let resolve!: () => void;
  const health = createRuntimeHealth(
    () =>
      new Promise<void>((r) => {
        resolve = r;
      }),
    undefined,
    10,
  );
  health.started();
  assert.equal((await health.readiness()).status, 'unavailable');
  const read = health.readiness();
  health.drain();
  resolve();
  assert.equal((await read).status, 'draining');
});

test('background stop prevents new polls and waits for the current handler', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let finish!: () => void;
  let calls = 0;
  const loop = createBackgroundLoop(
    async () => {
      calls++;
      await new Promise<void>((r) => {
        finish = r;
      });
    },
    () => {},
  );
  loop.start(100);
  loop.start(100);
  t.mock.timers.tick(500);
  assert.equal(calls, 1);
  let stopped = false;
  const stopping = loop.stop().then(() => {
    stopped = true;
  });
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(stopped, false);
  finish();
  await stopping;
  assert.equal(calls, 1);
  await loop.stop();
});

test('background errors are handled and a synchronous throw does not stop later polling', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let errors = 0;
  const loop = createBackgroundLoop(
    async () => {
      throw Error('fixture');
    },
    () => {
      errors++;
    },
  );
  loop.start(100);
  t.mock.timers.tick(100);
  await loop.stop();
  assert.equal(errors, 1);
});

test('synchronous polling failures remain bounded and allow a later poll', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let errors = 0;
  const loop = createBackgroundLoop(
    () => {
      throw Error('fixture');
    },
    () => {
      errors++;
    },
  );
  await loop.stop();
  loop.start(10);
  t.mock.timers.tick(20);
  await loop.stop();
  assert.equal(errors, 2);
});

test('shutdown waits for every handler and closes persistence even if stopping HTTP fails', async () => {
  const { drainAndClose } = await import('../../../src/modules/workspace-foundation/lifecycle.ts');
  let finish!: () => void;
  let closed = false;
  const worker = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const shutdown = drainAndClose(
    [Promise.reject(Error('receiver was not started')), worker],
    async () => {
      closed = true;
    },
  );
  await Promise.resolve();
  assert.equal(closed, false);
  finish();
  await assert.rejects(shutdown, /SHUTDOWN_FAILED/);
  assert.equal(closed, true);
  let closes = 0;
  await drainAndClose([Promise.resolve()], async () => {
    closes++;
  });
  assert.equal(closes, 1);
});
