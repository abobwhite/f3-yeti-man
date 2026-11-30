import assert from 'node:assert/strict';
import test from 'node:test';
import { createManualCapture } from '../../../src/modules/entry-capture/manual-command.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

function submissionFixture(now: Date, timezone = 'America/Chicago') {
  const f = manualFixture();
  const draft = { ...f.draft, expiresAt: new Date(now.getTime() + 30 * 60_000) };
  let queued = 0;
  const capture = createManualCapture({
    drafts: {
      async get() {
        return draft;
      },
      async queue() {
        queued++;
      },
    } as never,
    configuration: {
      async assertConfigured() {
        return { ...f.config, timezone };
      },
    },
    entries: {} as never,
    async assertActive() {},
    async enqueue() {},
    now: () => now,
  });
  return { ...f, capture, queued: () => queued };
}

test('future workout dates and same-day future times never enter the save queue', async () => {
  const f = submissionFixture(new Date('2026-11-23T12:00:00Z'));
  for (const values of [
    { ...f.values, localDate: '2026-11-24' },
    { ...f.values, localStartTime: '06:01' },
  ]) {
    await assert.rejects(
      f.capture.submit({} as never, f.draft._id, 1, f.state(values), 'VONE'),
      /future/,
    );
    assert.equal(f.queued(), 0);
  }
});

test('at-start and past regional workouts still queue, including the prior local date across UTC midnight', async () => {
  const f = submissionFixture(new Date('2026-11-24T01:00:00Z'));
  for (const localStartTime of ['19:00', '18:59']) {
    await f.capture.submit(
      {} as never,
      f.draft._id,
      1,
      f.state({ ...f.values, localStartTime }),
      'VONE',
    );
  }
  assert.equal(f.queued(), 2);
});

test('prequeue reference validation rejects DST gaps and requests an offset for repeated times', async () => {
  const f = submissionFixture(new Date('2026-11-23T12:00:00Z'));
  for (const [localDate, localStartTime, expected] of [
    ['2026-03-08', '02:30', /does not exist/],
    ['2026-11-01', '01:30', /UTC offset/],
    ['2026-02-30', '05:30', /real workout date/],
  ] as const) {
    await assert.rejects(
      f.capture.submit(
        {} as never,
        f.draft._id,
        1,
        f.state({ ...f.values, localDate, localStartTime }),
        'VONE',
      ),
      expected,
    );
    assert.equal(f.queued(), 0);
  }
  await f.capture.submit(
    {} as never,
    f.draft._id,
    1,
    f.state({ ...f.values, localDate: '2026-11-01', localStartTime: '01:30', offset: '-06:00' }),
    'VONE',
  );
  assert.equal(f.queued(), 1);
});
