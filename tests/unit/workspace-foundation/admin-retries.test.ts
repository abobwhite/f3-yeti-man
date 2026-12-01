import assert from 'node:assert/strict';
import test from 'node:test';
import {
  adminRetryDelay,
  assertAdminAttempt,
} from '../../../src/modules/workspace-foundation/admin-retries.ts';

test('admin retry pacing leaves the first attempt immediate and backs off only bounded retries', () => {
  const limits = { maxAttempts: 3, deadline: 10000 };
  assert.equal(adminRetryDelay(1, limits, 0), 0);
  assert.equal(adminRetryDelay(2, limits, 0), 500);
  assert.equal(adminRetryDelay(3, limits, 0), 1000);
  assert.equal(adminRetryDelay(8, { ...limits, maxAttempts: 10 }, 0), 1000);
  assert.equal(adminRetryDelay(3, undefined, 0), 0);
  assert.doesNotThrow(() => assertAdminAttempt(100, undefined, 100000));
  assert.throws(() => adminRetryDelay(4, limits, 0), /ADMIN_TRANSACTION_RETRY_EXHAUSTED/);
  assert.throws(() => adminRetryDelay(2, limits, 10000), /ADMIN_TRANSACTION_RETRY_EXHAUSTED/);
});

test('backoff fits the remaining deadline and an expired wait cannot start authorization writes', () => {
  const limits = { maxAttempts: 3, deadline: 200 };
  assert.equal(adminRetryDelay(2, limits, 100), 100);
  assert.doesNotThrow(() => assertAdminAttempt(2, limits, 199));
  assert.throws(() => assertAdminAttempt(2, limits, 200), /ADMIN_TRANSACTION_RETRY_EXHAUSTED/);
  assert.throws(() => assertAdminAttempt(2, limits, 201), /ADMIN_TRANSACTION_RETRY_EXHAUSTED/);
});
