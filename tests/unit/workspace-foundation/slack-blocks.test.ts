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

test('complete admin lists obey Slack capacity without offering a partial submission', async () => {
  const { singleListView, sectionBlock } = await import('../../../src/shared/slack-blocks.ts');
  const original = {
    type: 'modal',
    callback_id: 'test',
    private_metadata: 'draft-proof',
    submit: { type: 'plain_text', text: 'Apply' },
    blocks: Array.from({ length: 101 }, () => sectionBlock('item')),
  };
  const limited = singleListView(original);
  assert.equal('submit' in limited, false);
  assert.equal(limited.private_metadata, 'draft-proof');
  assert.match(JSON.stringify(limited), /complete list exceeds Slack/);
  assert.equal(original.blocks.length, 101);
  assert.equal(original.submit.text, 'Apply');
  const fits = { type: 'home', blocks: original.blocks.slice(0, 100) };
  assert.equal(singleListView(fits), fits);
});

test('unified markdown lists pack whole paragraphs within the section text limit', async () => {
  const { sectionParagraphs } = await import('../../../src/shared/slack-blocks.ts');
  const paragraphs = ['First <@UONE>', 'x'.repeat(2490), 'Last <@UTWO>'];
  const blocks = sectionParagraphs(paragraphs);
  assert.ok(blocks.every((b) => b.text.text.length <= 2500));
  assert.equal(blocks.map((b) => b.text.text).join('\n\n'), paragraphs.join('\n\n'));
  assert.deepEqual(sectionParagraphs([]), []);
  assert.equal(
    sectionParagraphs(['x'.repeat(5001)])
      .map((b) => b.text.text)
      .join('').length,
    5001,
  );
});
