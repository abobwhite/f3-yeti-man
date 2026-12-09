import assert from 'node:assert/strict';
import test from 'node:test';
import { nationEditFixture } from '../../fixtures/nation-edit.ts';

test('missing-weather preview is discardable; explicit Save preserves F3 Nation App siblings and accepts one immutable exact/rounded snapshot', async () => {
  const f = await nationEditFixture();
  try {
    const before = structuredClone(f.detail.meta);
    await f.db
      .collection('f3Sources')
      .updateOne({}, { $set: { status: 'ignored', code: 'AUTOMATIC_CAPTURE_DISABLED' } });
    await f.edits.inspect(f.context, f.target);
    const preview = await f.edits.preview(f.context, f.target, -0.5);
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('nationEditOperations').countDocuments(), 0);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    assert.equal(preview.impact.scoringTemperatureF, -1);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    const row = await f.edits.result(f.context, preview.request.operationId);
    assert.equal(row.status, 'succeeded');
    assert.equal(f.writes(), 1);
    assert.ok(row.entryId);
    const entry = await f.entries.getEntry(f.context, row.entryId);
    assert.equal(entry.temperatureF, -1);
    assert.equal(entry.temperatureSnapshot?.temperatureF, -0.5);
    assert.equal(entry.temperatureSnapshot?.origin, 'f3-nation');
    assert.deepEqual(entry.paxUserIds, ['UPAX']);
    assert.deepEqual(entry.sourceQUserIds, ['UPAX']);
    assert.equal(entry.updatedBy, f.context.actorUserId);
    assert.deepEqual(f.detail.meta.custom, before.custom);
    assert.deepEqual(f.detail.meta.downrange_posts, before.downrange_posts);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal((await f.db.collection('f3Sources').findOne({}))?.entryId, row.entryId);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    await assert.rejects(f.edits.result(f.other, row.operationId), /FORBIDDEN/);
    await assert.rejects(
      f.edits.submit(f.context, { ...preview.request, temperatureF: 30 }),
      /OPERATION_KEY_CONFLICT/,
    );
  } finally {
    await f.harness.close();
  }
});
test('existing F3 Nation App temperature is adopted without an upstream write; a changed value demands a new review', async () => {
  const f = await nationEditFixture();
  try {
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 20.5,
      observed_at: '2026-11-23T05:30:00Z',
    };
    const preview = await f.edits.preview(f.context, f.target);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 0);
    const next = await f.edits.preview(f.context, f.target);
    f.detail.meta.weather = {
      status: 'captured',
      source: 'nws',
      temperature_f: 10,
      observed_at: '2026-11-23T05:30:00Z',
    };
    await f.edits.submit(f.context, next.request);
    await f.edits.runOnce();
    assert.equal((await f.edits.result(f.context, next.request.operationId)).status, 'review');
    assert.equal(f.writes(), 0);
    assert.equal((await f.db.collection('entries').findOne({}))?.temperatureF, 21);
  } finally {
    await f.harness.close();
  }
});
test('uncertain remote writes recover through read-back without a second POST or accepting an unconfirmed value', async () => {
  const f = await nationEditFixture();
  try {
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    f.controls.afterWrite = async () => {
      f.controls.failReads = true;
    };
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'uncertain',
    );
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    f.controls.failReads = false;
    f.controls.afterWrite = undefined;
    await f.edits.result(f.context, preview.request.operationId, true);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
  } finally {
    await f.harness.close();
  }
});
test('a season lock after F3 Nation App success leaves scoring pending until explicit recovery, without rolling back or rewriting F3 Nation App', async () => {
  const f = await nationEditFixture();
  try {
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    f.controls.afterWrite = async () => {
      await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    };
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    const pending = await f.edits.result(f.context, preview.request.operationId);
    assert.equal(pending.status, 'review');
    assert.match(pending.resultCode ?? '', /NATION_SAVED_LOCAL_PENDING/);
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    await f.edits.result(f.context, preview.request.operationId, true);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 1);
  } finally {
    await f.harness.close();
  }
});
test('locks, changed configuration, source edits and revoked permissions stop before the upstream write', async () => {
  for (const failure of ['lock', 'configuration', 'source', 'local']) {
    const f = await nationEditFixture();
    try {
      const preview = await f.edits.preview(f.context, f.target, 20.5);
      if (failure === 'lock')
        await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
      if (failure === 'configuration')
        await f.db.collection('regionConfigurations').updateOne({}, { $inc: { revision: 1 } });
      if (failure === 'source')
        await f.db.collection('f3Sources').updateOne({}, { $inc: { version: 1 } });
      if (failure === 'local') f.controls.localActive = false;
      await f.edits.submit(f.context, preview.request);
      await f.edits.runOnce();
      const row = await f.repository.get(f.context, preview.request.operationId);
      assert.equal(row.status, 'review', failure);
      assert.equal(f.writes(), 0, failure);
      assert.equal(await f.db.collection('entries').countDocuments(), 0, failure);
    } finally {
      await f.harness.close();
    }
  }
});

test('an explicit correction retains captured context and old points until F3 Nation App confirms, including a lock after remote success', async () => {
  const f = await nationEditFixture();
  try {
    const captured = {
      status: 'captured',
      source: 'nws',
      temperature_f: 40.5,
      observed_at: '2026-11-23T05:30:00Z',
      wind_speed_mph: 7,
    };
    f.detail.meta.weather = captured;
    const initial = await f.edits.preview(f.context, f.target);
    await f.edits.submit(f.context, initial.request);
    await f.edits.runOnce();
    const first = await f.edits.result(f.context, initial.request.operationId);
    assert.equal(first.status, 'succeeded');
    assert.equal(f.writes(), 0);
    assert.ok(first.entryId);
    const same = await f.edits.preview(f.context, f.target, 40.5);
    await f.edits.submit(f.context, same.request);
    await f.edits.runOnce();
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    const changed = await f.edits.preview(f.context, f.target, -0.5);
    f.controls.afterWrite = async () => {
      await f.db.collection('seasons').updateOne({}, { $set: { locked: true } });
    };
    await f.edits.submit(f.context, changed.request);
    await f.edits.runOnce();
    assert.equal(f.writes(), 1);
    assert.equal((await f.entries.getEntry(f.context, first.entryId)).temperatureF, 41);
    assert.equal((await f.edits.result(f.context, changed.request.operationId)).status, 'review');
    assert.deepEqual((f.detail.meta.weather as Record<string, unknown>).original_capture, captured);
    assert.equal((f.detail.meta.weather as Record<string, unknown>).wind_speed_mph, 7);
    await f.db.collection('seasons').updateOne({}, { $set: { locked: false } });
    await f.edits.result(f.context, changed.request.operationId, true);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, changed.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 1);
    const corrected = await f.entries.getEntry(f.context, first.entryId);
    assert.equal(corrected.temperatureF, -1);
    assert.equal(corrected.temperatureSnapshot?.temperatureF, -0.5);
    assert.equal(
      corrected.temperatureSnapshot?.origin === 'f3-nation'
        ? corrected.temperatureSnapshot.weatherSource
        : null,
      'manual',
    );
    const revision = await f.db.collection('entryRevisions').findOne({ version: 2 });
    assert.equal(revision?.before.temperatureSnapshot.temperatureF, 40.5);
    assert.equal(revision?.before.temperatureSnapshot.weatherSource, 'nws');
  } finally {
    await f.harness.close();
  }
});

test('an unresolved remote write prevents a second operation from blindly posting to the same official event', async () => {
  const f = await nationEditFixture();
  try {
    const first = await f.edits.preview(f.context, f.target, 20.5);
    f.controls.afterWrite = async () => {
      delete f.detail.meta.weather;
      f.controls.failReads = true;
    };
    await f.edits.submit(f.context, first.request);
    await f.edits.runOnce();
    assert.equal(
      (await f.repository.get(f.context, first.request.operationId)).status,
      'uncertain',
    );
    f.controls.failReads = false;
    f.controls.afterWrite = undefined;
    const second = await f.edits.preview(f.context, f.target, 30);
    await f.edits.submit(f.context, second.request);
    await f.edits.runOnce();
    const blocked = await f.edits.result(f.context, second.request.operationId);
    assert.equal(blocked.resultCode, 'NATION_WRITE_IN_PROGRESS');
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
  } finally {
    await f.harness.close();
  }
});

test('an actually killed writer leaves a durable unknown boundary; lease recovery reads only and never posts a second attempt', async () => {
  const { spawn } = await import('node:child_process'),
    { once } = await import('node:events');
  const f = await nationEditFixture();
  try {
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, preview.request);
    const child = spawn(process.execPath, ['tests/fixtures/nation-edit-crash-worker.ts'], {
      env: {
        ...process.env,
        NATION_TEST_URI: f.harness.uri,
        NATION_TEST_DATABASE: f.db.databaseName,
        NATION_TEST_OPERATION: preview.request.operationId,
        NATION_TEST_NOW: f.now().toISOString(),
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (part) => {
      stderr += part;
    });
    const [_code, signal] = await once(child, 'exit');
    assert.equal(signal, 'SIGKILL', stderr);
    assert.equal(
      (await f.repository.get(f.context, preview.request.operationId)).remoteStarted,
      true,
    );
    f.tick(120001);
    await f.edits.runOnce();
    assert.equal(
      (await f.edits.result(f.context, preview.request.operationId)).status,
      'uncertain',
    );
    assert.equal(f.writes(), 0);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
  } finally {
    await f.harness.close();
  }
});

test('a crash after local commit recovers as a no-op from durable confirmation and never repeats the remote write or scoring revision', async () => {
  const { createNationEdits } = await import('../../../src/modules/entry-capture/nation-edits.ts');
  const f = await nationEditFixture();
  try {
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, preview.request);
    const crashing = createNationEdits({
      ...f.editOptions,
      repository: {
        ...f.repository,
        finish: async () => {
          throw new Error('SIMULATED_PROCESS_EXIT_AFTER_COMMIT');
        },
      },
    });
    await assert.rejects(crashing.runOnce(), /SIMULATED_PROCESS_EXIT_AFTER_COMMIT/);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(f.writes(), 1);
    assert.equal(
      (await f.repository.get(f.context, preview.request.operationId)).status,
      'succeeded',
    );
    // A summary relocation or source edit after commit must not invalidate its receipt.
    await f.db.collection('f3Sources').updateOne({}, { $inc: { version: 1 } });
    f.tick(120001);
    const restarted = createNationEdits(f.editOptions);
    await restarted.runOnce();
    assert.equal(
      (await restarted.result(f.context, preview.request.operationId)).status,
      'succeeded',
    );
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entryRevisions').countDocuments(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 1);
  } finally {
    await f.harness.close();
  }
});

test('weather-lock acquisition and release roll back with their operation state, and stale owners cannot leave orphan locks', async () => {
  const { createNationEditRepository } = await import(
    '../../../src/modules/entry-capture/nation-edit-repository.ts'
  );
  const f = await nationEditFixture();
  try {
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, preview.request);
    const row = await f.repository.claim();
    assert.ok(row);
    const write = {
      eventInstanceId: 30,
      regionId: 10,
      aoId: 20,
      localDate: '2026-11-23',
      temperatureF: 20.5,
      operationId: row.operationId,
      actor: { nationUserId: 7, teamId: 'TONE', userId: 'UADMIN' },
      replace: false,
    };
    const failing = (collection: string, method: string) =>
      createNationEditRepository(
        {
          client: f.db.client,
          collection(name: string) {
            const real = f.db.collection(name);
            return name === collection
              ? new Proxy(real, {
                  get(target, key) {
                    if (key === method)
                      return async () => {
                        throw new Error('INJECTED_ATOMIC_BOUNDARY');
                      };
                    const value = Reflect.get(target, key);
                    return typeof value === 'function' ? value.bind(target) : value;
                  },
                })
              : real;
          },
        } as never,
        f.now,
      );
    await assert.rejects(
      failing('nationEditOperations', 'updateOne').writing(row, write),
      /INJECTED/,
    );
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
    assert.equal((await f.repository.get(f.context, row.operationId)).remoteStarted, false);
    await f.repository.writing(row, write);
    for (const action of ['confirmed', 'noWrite'] as const) {
      await assert.rejects(failing('nationWeatherWrites', 'deleteOne')[action](row), /INJECTED/);
      const current = await f.repository.get(f.context, row.operationId);
      assert.equal(current.remoteStarted, true);
      assert.equal(current.remoteComplete, false);
      assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 1);
    }
    await f.repository.noWrite(row);
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
    f.tick(120001);
    await assert.rejects(f.repository.writing(row, write), /NATION_OPERATION_CHANGED/);
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
    const next = await f.repository.claim();
    assert.ok(next);
    await f.repository.writing(next, write);
    await f.repository.confirmed(next);
    assert.equal((await f.repository.get(f.context, row.operationId)).remoteComplete, true);
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
  } finally {
    await f.harness.close();
  }
});

test('API-key write denials and missing-key failures preserve specific results, old data and release their write locks', async () => {
  for (const kind of ['denied', 'missing-key']) {
    const f = await nationEditFixture();
    try {
      const previous = structuredClone(f.detail.meta);
      const preview = await f.edits.preview(f.context, f.target, 20.5);
      const update = f.api.updateEventInstance;
      if (kind === 'denied') f.controls.writeDeniedStatus = 403;
      else
        f.api.updateEventInstance = async () => {
          throw new Error('F3_API_WRITE_UNAUTHORIZED');
        };
      await f.edits.submit(f.context, preview.request);
      await f.edits.runOnce();
      const row = await f.edits.result(f.context, preview.request.operationId);
      assert.equal(row.status, 'review');
      assert.equal(
        row.resultCode,
        kind === 'denied' ? 'NATION_WRITE_AUTHORIZATION_DENIED' : 'F3_API_WRITE_UNAUTHORIZED',
      );
      assert.equal(row.remoteStarted, false);
      assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
      assert.equal(await f.db.collection('entries').countDocuments(), 0);
      assert.deepEqual(f.detail.meta, previous);
      const attempts = f.writes();
      await f.edits.result(f.context, row.operationId, true);
      await f.edits.runOnce();
      assert.equal(f.writes(), attempts, 'checking a known rejected operation never resends it');
      f.controls.writeDeniedStatus = undefined;
      f.api.updateEventInstance = update;
      const next = await f.edits.preview(f.context, f.target, 20.5);
      await f.edits.submit(f.context, next.request);
      await f.edits.runOnce();
      assert.equal((await f.edits.result(f.context, next.request.operationId)).status, 'succeeded');
      assert.equal(f.writes(), attempts + 1);
    } finally {
      await f.harness.close();
    }
  }
});

test('a known identity failure after write intent but before POST releases the lock for an explicit retry', async () => {
  const f = await nationEditFixture();
  try {
    const get = f.api.get;
    f.api.get = async (path) => {
      if (
        path.startsWith('/v1/slack/user/') &&
        (await f.db.collection('nationEditOperations').findOne({ remoteStarted: true }))
      )
        throw new Error('F3_API_UNAVAILABLE');
      return get(path);
    };
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    const row = await f.edits.result(f.context, preview.request.operationId);
    assert.equal(row.resultCode, 'NATION_IDENTITY_LOOKUP_FAILED');
    assert.equal(row.remoteStarted, false);
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 0);
    assert.equal(f.writes(), 0);
    f.api.get = get;
    const next = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, next.request);
    await f.edits.runOnce();
    assert.equal((await f.edits.result(f.context, next.request.operationId)).status, 'succeeded');
    assert.equal(f.writes(), 1);
  } finally {
    await f.harness.close();
  }
});

test('missing credentials during recovery cannot release an earlier unknown write for a blind second POST', async () => {
  const { createNationEdits } = await import('../../../src/modules/entry-capture/nation-edits.ts');
  const f = await nationEditFixture();
  try {
    f.controls.afterWrite = async () => {
      f.controls.failReads = true;
    };
    const preview = await f.edits.preview(f.context, f.target, 20.5);
    await f.edits.submit(f.context, preview.request);
    await f.edits.runOnce();
    f.controls.failReads = false;
    await f.edits.result(f.context, preview.request.operationId, true);
    const recovery = createNationEdits({
      ...f.editOptions,
      writer: {
        ...f.writer,
        async recover() {
          throw new Error('F3_API_WRITE_UNAUTHORIZED');
        },
      },
    });
    await recovery.runOnce();
    const row = await f.edits.result(f.context, preview.request.operationId);
    assert.equal(row.resultCode, 'F3_API_WRITE_UNAUTHORIZED');
    assert.equal(row.remoteStarted, true);
    assert.equal(await f.db.collection('nationWeatherWrites').countDocuments(), 1);
    assert.equal(f.writes(), 1);
    assert.equal(await f.db.collection('entries').countDocuments(), 0);
  } finally {
    await f.harness.close();
  }
});
