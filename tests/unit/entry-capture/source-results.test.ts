import assert from 'node:assert/strict';
import test from 'node:test';
import { renderSourceResult } from '../../../src/modules/entry-capture/source-results.ts';

test('source notices explain review and recovery without claiming credit or exposing upstream content', () => {
  assert.match(renderSourceResult('WEATHER_REVIEW').text, /weather.*Nation/i);
  assert.match(
    renderSourceResult('manual-review', 'slack://channel?team=TONE&id=CAO&message=1.1').text,
    /preserved/,
  );
  assert.match(renderSourceResult('archived').text, /Archived/);
  assert.match(renderSourceResult('reference-review').text, /date.*time.*AO/i);
  assert.match(renderSourceResult('no-local-attendees').text, /local/);
  assert.match(
    renderSourceResult('saved', 'slack://channel?team=TONE&id=CAO&message=1.1').text,
    /View entry/,
  );
  assert.throws(() => renderSourceResult('private exception details'));
});
