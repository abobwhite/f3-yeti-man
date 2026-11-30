import assert from 'node:assert/strict';
import test from 'node:test';
import { modalErrorBlock } from '../../../src/shared/slack-blocks.ts';

test('modal error alerts retain complete actionable text within Slack limits', () => {
  const text = 'Review the saved entry before retrying.';
  assert.deepEqual(modalErrorBlock(text), {
    type: 'alert',
    level: 'error',
    text: { type: 'mrkdwn', text },
  });
  assert.equal(modalErrorBlock('x'.repeat(500)).text.text.length, 500);
  for (const invalid of ['', 'x'.repeat(501)])
    assert.throws(() => modalErrorBlock(invalid), RangeError);
});
