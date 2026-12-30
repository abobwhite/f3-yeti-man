import assert from 'node:assert/strict';
import test from 'node:test';
import type { ClientSession } from 'mongodb';
import { defaultScoringBands } from '../../../src/modules/entry-ledger/scoring.ts';
import type {
  ReadyConfiguration,
  SetupInput,
} from '../../../src/modules/workspace-foundation/configuration.ts';
import { wizardError } from '../../../src/modules/workspace-foundation/configuration-wizard/errors.ts';
import type { Wizard } from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import {
  applyWizardAction,
  initialWizard,
  mergeWizardValues,
  timezones,
} from '../../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import type { ConfigurationDraft } from '../../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import { parseChallengeThreshold } from '../../../src/shared/challenge-threshold.ts';
import { manualFixture } from '../../fixtures/manual-entry.ts';

function present<T>(value: T | undefined): T {
  assert.ok(value !== undefined);
  return value;
}
const suggested = {
  regionName: 'Region',
  f3NationRegionId: 10,
  timezone: 'America/Chicago',
  aos: [],
  scoringBands: [...defaultScoringBands],
  automaticBackblastRepliesEnabled: false,
};
const empty = () =>
  initialWizard(
    { configuration: undefined, seasons: [], scoringReadOnly: false },
    suggested,
    new Date('2026-11-29T12:00:00Z'),
  );
const field = (value: string) => ({ value: { value } });
test('wizard starts with readable timezone and season defaults', () => {
  const s = empty();
  assert.equal(s.content.timezone, 'America/Chicago');
  assert.match(
    present(timezones.find((x) => x.value === s.content.timezone)).label,
    /Central Time/,
  );
  assert.equal(s.content.seasons[0].startDate, '2026-12-01');
  assert.throws(
    () =>
      applyWizardAction({ ...s, content: { ...s.content, f3NationRegionId: undefined } }, 'next'),
    /F3_REGION_REQUIRED/,
  );
});

test('read-only scores, forged IDs/times and invalid scoring partitions cannot bypass the wizard', () => {
  let s = empty();
  s = { ...s, route: { step: 'scoring', page: 0 } };
  s = applyWizardAction(s, 'add_band');
  assert.throws(() => applyWizardAction(s, 'next'), /scoring|temperature|band|number/i);
  s = { ...empty(), scoringReadOnly: true, route: { step: 'scoring', page: 0 } };
  assert.throws(() => applyWizardAction(s, 'add_band'), /SCORING_HISTORY_READ_ONLY/);
  s = { ...empty(), route: { step: 'aos', page: 0 } };
  assert.throws(() => applyWizardAction(s, 'edit_ao', crypto.randomUUID()), /ITEM_NOT_FOUND/);
});

import { createWizardService } from '../../../src/modules/workspace-foundation/configuration-wizard/service.ts';

function serviceFixture(
  options: {
    configuration?: ReadyConfiguration;
    downrangeDefault?: () => Promise<string | null>;
    backfill?: boolean;
  } = {},
) {
  let stored: ConfigurationDraft;
  let saving = false;
  let fail = '';
  let denied = false;
  let jobStatus: 'pending' | 'failed' | 'uncertain' | 'missing' = 'pending';
  let lostCommit = false;
  let clock = new Date('2026-11-29T12:00:00Z');
  const calls: string[] = [];
  const drafts = {
    create: async (_c: unknown, w: Wizard, expiresAt: Date) =>
      (stored = {
        ...structuredClone(w),
        _id: crypto.randomUUID(),
        teamId: 'TONE',
        regionId: crypto.randomUUID(),
        actorUserId: 'UADMIN',
        version: 1,
        status: 'editing',
        viewId: 'VONE',
        expiresAt,
      }),
    get: async () => structuredClone(stored),
    latest: async () => (stored ? structuredClone(stored) : undefined),
    operationState: async () => jobStatus,
    replace: async (_c: unknown, b: ConfigurationDraft, a: ConfigurationDraft) => {
      assert.equal(b.version, stored.version);
      stored = structuredClone(a);
      return structuredClone(stored);
    },
  };
  const contexts = {
    requireAdmin: async () => {
      if (denied) throw new Error('NOT_FOUND_OR_FORBIDDEN');
    },
    withAdminCommit: async <T>(_c: unknown, action: (session: ClientSession) => Promise<T>) => {
      saving = true;
      try {
        const result = await action({} as ClientSession);
        if (lostCommit && stored.status === 'saved') throw new Error('COMMIT_ACK_LOST');
        return result;
      } finally {
        saving = false;
      }
    },
  };
  const backend = {
    load: async () => ({
      configuration: options.configuration,
      seasons: [],
      scoringReadOnly: false,
    }),
    prepare: async (_c: unknown, input: SetupInput) => {
      assert.equal(saving, false);
      calls.push('prepare');
      return input;
    },
    save: async () => {
      calls.push('save');
      if (fail) throw new Error(fail);
    },
  };
  const service = createWizardService({
    drafts: drafts as never,
    contexts,
    backend,
    suggested: () => suggested,
    directory: {
      searchRegions: async () => [{ id: 10, name: 'Region' }],
      region: async (id) => ({
        id,
        name: 'Region',
        aos: [{ id: 20, name: 'AO', schedule: { mon: ['05:30'] }, suggestedChannelId: 'CAO' }],
      }),
    },
    enqueue: async () => {
      assert.equal(saving, true);
      calls.push('enqueue');
      return { _id: crypto.randomUUID(), operationKey: 'test', status: 'pending' as const };
    },
    now: () => clock,
    ...(options.backfill
      ? {
          startBackfill: async (_context, selection, session) => {
            assert.ok(saving && session);
            assert.equal(selection.id, stored.content.seasons[0].id);
            assert.equal(selection.cutoff.toISOString(), '2026-11-29T12:00:00.000Z');
            calls.push('backfill');
          },
        }
      : {}),
    ...(options.downrangeDefault ? { downrangeDefault: options.downrangeDefault } : {}),
  });
  return {
    service,
    calls,
    get stored() {
      return stored;
    },
    terminal(status: 'failed' | 'uncertain' | 'missing') {
      jobStatus = status;
    },
    loseCommit() {
      lostCommit = true;
    },
    deny() {
      denied = true;
    },
    expire() {
      clock = new Date(clock.getTime() + 61 * 60_000);
    },
    failure(code: string) {
      fail = code;
    },
  };
}
test('orchestration keeps navigation draft-only, gates final review and queues once before external validation/atomic save', async () => {
  const f = serviceFixture(),
    c = {} as never;
  let d = await f.service.open(c);
  await assert.rejects(f.service.queue(c, d._id, d.version, 'VONE'), /REVIEW_REQUIRED/);
  d = await f.service.change(c, d._id, d.version, { region_name: field('Region') }, 'next');
  assert.deepEqual(f.calls, []);
  // Model the completed UI proposal; the real repository still binds tenant, actor and version.
  f.stored.content.aos = [
    {
      id: crypto.randomUUID(),
      name: 'AO',
      f3NationAoId: 20,
      channelId: 'CAO',
      active: true,
      workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:30' }],
    },
  ];
  f.stored.route.step = 'review';
  d = await f.service.queue(c, d._id, d.version, 'VONE');
  await f.service.queue(c, d._id, d.version - 1, 'VONE');
  assert.deepEqual(f.calls, ['enqueue']);
  d = await f.service.commit(c, d._id, present(d.operationKey), {} as never);
  assert.equal(d.status, 'saved');
  assert.deepEqual(f.calls, ['enqueue', 'prepare', 'save']);
  await f.service.commit(c, d._id, present(d.operationKey), {} as never);
  await f.service.cancel(c, d._id);
  assert.equal(f.stored.status, 'saved');
  assert.equal(f.calls.filter((x) => x === 'save').length, 1);
});
test('expired/revoked drafts cannot move or queue; known commit conflicts retain the proposal without reporting success', async () => {
  const f = serviceFixture(),
    c = {} as never;
  let d = await f.service.open(c);
  f.expire();
  await assert.rejects(f.service.change(c, d._id, d.version, {}, 'next'), /DRAFT_EXPIRED/);
  const g = serviceFixture();
  d = await g.service.open(c);
  g.deny();
  await assert.rejects(g.service.change(c, d._id, d.version, {}, 'next'), /NOT_FOUND_OR_FORBIDDEN/);
  const h = serviceFixture();
  d = await h.service.open(c);
  h.stored.content.regionName = 'Proposal';
  h.stored.content.aos = [
    {
      id: crypto.randomUUID(),
      name: 'AO',
      f3NationAoId: 20,
      channelId: 'CAO',
      active: true,
      workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:30' }],
    },
  ];
  h.stored.route.step = 'review';
  h.failure('SEASON_CATALOG_CONFLICT');
  d = await h.service.queue(c, d._id, d.version, 'VONE');
  h.expire(); // Validation may finish after the original editing window expires.
  d = await h.service.commit(c, d._id, present(d.operationKey), {} as never);
  assert.equal(d.status, 'editing');
  assert.equal(d.content.regionName, 'Proposal');
  assert.match(present(d.error), /Seasons changed/);
  assert.equal(d.expiresAt.toISOString(), '2026-11-29T14:01:00.000Z');
  assert.equal((await h.service.attach(c, d._id, 'VRETRY')).status, 'editing');
});
test('late modal closes cannot cancel a later editing generation, and channel eligibility errors reopen the draft', async () => {
  const f = serviceFixture(),
    c = {} as never;
  let d = await f.service.open(c);
  d = await f.service.attach(c, d._id, 'VONE');
  const staleVersion = d.version;
  d = await f.service.change(c, d._id, d.version, { region_name: field('Region') }, 'next');
  await f.service.cancel(c, d._id, staleVersion, 'VONE');
  assert.equal(f.stored.status, 'editing');
  const h = serviceFixture();
  d = await h.service.open(c);
  h.stored.content.regionName = 'Proposal';
  h.stored.content.aos = [
    {
      id: crypto.randomUUID(),
      name: 'AO',
      f3NationAoId: 20,
      channelId: 'CAO',
      active: true,
      persisted: false,
      workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:30' }],
    },
  ];
  h.stored.route.step = 'review';
  h.failure('Destination is not a writable local public channel.');
  d = await h.service.queue(c, d._id, d.version, 'VONE');
  d = await h.service.commit(c, d._id, present(d.operationKey), {} as never);
  assert.equal(d.status, 'editing');
  assert.match(present(d.error), /channel/i);
});

test('season editors use generated immutable selectors, validate dates, preserve locked values and support removal', () => {
  let s = { ...empty(), route: { step: 'seasons' as const, page: 0 } };
  s = applyWizardAction(s, 'add_season') as typeof s;
  const id = present(s.route.id),
    selector = present(s.content.seasons.at(-1)).selector;
  assert.throws(() => applyWizardAction(s, 'next'), /season label/);
  s = mergeWizardValues(s, {
    season_label: field('Winter'),
    season_start: { value: { selected_date: '2028-02-29' } },
    season_end: { value: { selected_date: '2028-03-31' } },
  }) as typeof s;
  s = applyWizardAction(s, 'next') as typeof s;
  assert.equal(s.route.step, 'seasons');
  assert.equal(present(s.content.seasons.at(-1)).selector, selector);
  s = applyWizardAction(s, 'edit_season', id) as typeof s;
  present(s.content.seasons.at(-1)).locked = true;
  const unchanged = mergeWizardValues(s, {
    season_label: field('Forged'),
    season_start: { value: { selected_date: '2029-01-01' } },
  });
  assert.equal(present(unchanged.content.seasons.at(-1)).label, 'Winter');
  s = applyWizardAction(s, 'back') as typeof s;
  assert.throws(() => applyWizardAction(s, 'remove_season', id), /SEASON_LOCKED/);
  present(s.content.seasons.at(-1)).locked = false;
  s = applyWizardAction(s, 'remove_season', id) as typeof s;
  assert.equal(s.content.seasons.length, 1);
  const overlap = structuredClone(s);
  overlap.content.seasons.push({
    ...overlap.content.seasons[0],
    id: crypto.randomUUID(),
    selector: 'other',
  });
  assert.throws(() => applyWizardAction(overlap, 'next'), /overlap/);
});

test('scoring editors reject invalid integers, bounds and partitions, and readonly state ignores forged field values', () => {
  let s = applyWizardAction({ ...empty(), route: { step: 'scoring', page: 0 } }, 'add_band');
  const b = present(s.content.bands.at(-1));
  s = applyWizardAction(s, 'edit_band', b.id);
  s = mergeWizardValues(s, {
    [`band:${b.id}:minF`]: field('33'),
    [`band:${b.id}:maxF`]: field('120'),
    [`band:${b.id}:points`]: field('0'),
  });
  s = applyWizardAction(s, 'next');
  assert.equal(s.route.step, 'scoring');
  assert.throws(() => applyWizardAction(s, 'next'), /overlap/);
  s = applyWizardAction(s, 'remove_band', b.id);
  s = applyWizardAction(s, 'edit_band', s.content.bands[0].id);
  for (const values of [
    { minF: '-41', maxF: '0', points: '5' },
    { minF: '0', maxF: '-1', points: '5' },
    { minF: '-40', maxF: '0', points: '-1' },
    { minF: '-40.5', maxF: '0', points: '5' },
    { minF: '-40', maxF: '0', points: '9007199254740992' },
  ]) {
    const candidate = structuredClone(s);
    Object.assign(candidate.content.bands[0], values);
    assert.throws(() => applyWizardAction(candidate, 'next'));
  }
  const readonly = { ...s, scoringReadOnly: true, route: { step: 'scoring' as const, page: 0 } };
  assert.deepEqual(
    mergeWizardValues(readonly, { [`band:${s.content.bands[0].id}:points`]: field('99') }).content
      .bands,
    readonly.content.bands,
  );
  assert.throws(
    () => applyWizardAction(readonly, 'remove_band', b.id),
    /SCORING_HISTORY_READ_ONLY/,
  );
  assert.throws(
    () => applyWizardAction(readonly, 'edit_band', s.content.bands[0].id),
    /SCORING_HISTORY_READ_ONLY/,
  );
});
test('region, integrations and navigation reject forged control values and preserve clearing a user picker', () => {
  let s = empty();
  assert.throws(
    () =>
      mergeWizardValues(s, {
        timezone: { value: { selected_option: { value: 'Invalid/Timezone' } } },
      }),
    /listed timezone/,
  );
  assert.throws(() =>
    mergeWizardValues(s, { region_name: { value: { selected_option: { value: 7 } } } }),
  );
  s = applyWizardAction(s, 'back');
  assert.equal(s.route.step, 'region');
  for (const action of [
    'edit_ao',
    'add_season',
    'edit_season',
    'remove_season',
    'add_band',
    'edit_band',
    'remove_band',
    'toggle_replies',
  ])
    assert.throws(() => applyWizardAction(s, action, crypto.randomUUID()), /WRONG_STEP/);
  for (const value of ['-1', 'NaN', '1.5'])
    assert.throws(() => applyWizardAction(s, 'page', value), /INVALID_PAGE/);
  assert.throws(() => applyWizardAction(s, 'unknown'), /UNKNOWN_WIZARD_ACTION/);
  s = { ...s, route: { step: 'integrations', page: 0 } };
  s = applyWizardAction(s, 'toggle_replies');
  assert.throws(() => applyWizardAction(s, 'next'), /F3 Nation App/);
  s = mergeWizardValues(s, { source_user: { value: { selected_user: 'UF3' } } });
  s = applyWizardAction(s, 'next');
  assert.equal(s.route.step, 'administrators');
  s = applyWizardAction(s, 'back');
  s = mergeWizardValues(s, { source_user: { value: { selected_user: null } } });
  assert.equal(s.content.sourceUserId, '');
  s = applyWizardAction(s, 'toggle_replies');
  assert.equal(s.content.replies, false);
});

test('resuming advances the editing generation, rejects expired resumes and recovers terminal queued operations', async () => {
  const f = serviceFixture(),
    c = {} as never;
  const opened = await f.service.open(c);
  const attached = await f.service.attach(c, opened._id, 'VTWO');
  assert.ok(attached.version > opened.version);
  await assert.rejects(
    f.service.change(c, opened._id, opened.version, {}, 'back'),
    /DRAFT_VERSION_CONFLICT/,
  );
  f.expire();
  await assert.rejects(f.service.attach(c, opened._id, 'VTHREE'), /DRAFT_EXPIRED/);
});

test('terminal operation recovery and lost commit acknowledgments never duplicate settings or leave pending forever', async () => {
  const c = {} as never,
    f = serviceFixture();
  assert.equal(await f.service.latest(c), undefined);
  let d = await f.service.open(c);
  f.stored.content.regionName = 'Region';
  f.stored.content.aos = [
    {
      id: crypto.randomUUID(),
      name: 'AO',
      f3NationAoId: 20,
      channelId: 'CAO',
      active: true,
      persisted: false,
      workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:30' }],
    },
  ];
  f.stored.route.step = 'review';
  d = await f.service.queue(c, d._id, d.version, 'VONE');
  assert.equal((await f.service.latest(c))?.status, 'queued');
  f.terminal('uncertain');
  d = present(await f.service.latest(c));
  assert.equal(d.status, 'editing');
  assert.match(d.error ?? '', /did not complete/);
  const prior = d.operationKey;
  d = await f.service.attach(c, d._id, 'VTWO');
  d = await f.service.queue(c, d._id, d.version, 'VTWO');
  assert.notEqual(d.operationKey, prior);
  f.loseCommit();
  d = await f.service.commit(c, d._id, present(d.operationKey), {} as never);
  assert.equal(d.status, 'saved');
  assert.equal(f.calls.filter((x) => x === 'save').length, 1);
  const expired = serviceFixture();
  await expired.service.open(c);
  expired.expire();
  assert.equal(await expired.service.latest(c), undefined);
});

test('retained-entry date errors identify impacted entries for review', () => {
  assert.match(
    wizardError(new Error('SEASON_RETAINED_ENTRIES:entry-one,entry-two')) ?? '',
    /entry-one, entry-two/,
  );
});

test('removed directory controls and forged manual fields cannot change API-owned facts', () => {
  const s = empty();
  for (const action of ['add_ao', 'remove_ao', 'restore_ao', 'add_workout', 'remove_workout'])
    assert.throws(() => applyWizardAction(s, action), /F3_DIRECTORY_READ_ONLY/);
  assert.throws(() => applyWizardAction(s, 'link_f3'), /UNKNOWN_WIZARD_ACTION/);
  s.content.aos = [
    {
      id: crypto.randomUUID(),
      f3NationAoId: 20,
      name: 'Official',
      channelId: 'CAO',
      active: true,
      persisted: false,
      workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:31' }],
    },
  ];
  const region = mergeWizardValues(s, { region_name: field('Forged') });
  assert.equal(region.content.regionName, 'Region');
  s.route = { step: 'ao-editor', id: s.content.aos[0].id, page: 0 };
  const next = mergeWizardValues(s, {
    ao_name: field('Forged'),
    ao_legacy: field(crypto.randomUUID()),
    [`workout:${s.content.aos[0].workouts[0].id}`]: {
      wizard_field_time: { selected_time: '06:00' },
    },
  });
  assert.deepEqual(next.content.aos, s.content.aos);
});

test('new Integrations drafts propose a default only for undecided settings; saved clears and choices are never rediscovered', async () => {
  let lookups = 0;
  for (const choice of [undefined, null, 'CCHOSEN'] as const) {
    const configuration = {
      ...manualFixture().config,
      ...(choice !== undefined ? { downrangeChannelId: choice } : {}),
    };
    const f = serviceFixture({
      configuration,
      downrangeDefault: async () => {
        lookups++;
        return 'CDOWN';
      },
    });
    const before = lookups;
    const d = await f.service.open({} as never, 'integrations');
    assert.equal(d.content.downrangeChannelId, choice === undefined ? 'CDOWN' : (choice ?? ''));
    assert.equal(lookups - before, choice === undefined ? 1 : 0);
    assert.equal(configuration.downrangeChannelId, choice);
    await f.service.cancel({} as never, d._id, d.version, 'VONE');
    assert.equal(f.stored.status, 'cancelled');
    assert.deepEqual(f.calls, []);
  }
  const f = serviceFixture({
    configuration: manualFixture().config,
    downrangeDefault: async () => {
      throw new Error('Must not discover for another group');
    },
  });
  await f.service.open({} as never, 'region');
});

test('initial setup discovers downrange before opening the editor; submissions retain explicit emptiness without Slack lookups', async () => {
  let lookups = 0;
  const f = serviceFixture({
    downrangeDefault: async () => {
      lookups++;
      return 'CDOWN';
    },
  });
  let d = await f.service.open({} as never);
  assert.equal(lookups, 1);
  f.stored.route = { step: 'scoring', page: 0 };
  d = await f.service.change({} as never, d._id, d.version, {}, 'next');
  assert.equal(d.route.step, 'integrations');
  assert.equal(d.content.downrangeChannelId, 'CDOWN');
  assert.equal(lookups, 1);
  d = await f.service.change(
    {} as never,
    d._id,
    d.version,
    { downrange_channel: { value: { selected_channel: null } } },
    'toggle_replies',
  );
  assert.equal(d.content.downrangeChannelId, '');
  assert.equal(lookups, 1);
});

test('setup backfill starts once at commit only for an explicitly selected eligible season', async () => {
  const context = {} as never;
  for (const choice of ['selected', 'declined', 'cancelled'] as const) {
    const f = serviceFixture({ backfill: true });
    const draft = await f.service.open(context);
    f.stored.content.aos = [
      {
        id: crypto.randomUUID(),
        name: 'AO',
        f3NationAoId: 20,
        channelId: 'CAO',
        active: true,
        workouts: [{ id: crypto.randomUUID(), day: 'mon', time: '05:30' }],
      },
    ];
    f.stored.route.step = 'review';
    const season = f.stored.content.seasons[0];
    const state = { backfill_season: { value: { selected_option: { value: season.id } } } };
    await assert.rejects(
      f.service.queue(context, draft._id, draft.version, 'VONE', state),
      /BACKFILL_INVALID_SEASON/,
    );
    season.startDate = '2026-11-25';
    if (choice === 'cancelled') {
      await f.service.cancel(context, draft._id, draft.version, 'VONE');
      assert.deepEqual(f.calls, []);
      continue;
    }
    const queued = await f.service.queue(
      context,
      draft._id,
      draft.version,
      'VONE',
      choice === 'selected' ? state : undefined,
    );
    assert.deepEqual(f.calls, ['enqueue']);
    await f.service.commit(context, draft._id, present(queued.operationKey), {} as never);
    await f.service.commit(context, draft._id, present(queued.operationKey), {} as never);
    assert.deepEqual(f.calls, [
      'enqueue',
      'prepare',
      'save',
      ...(choice === 'selected' ? ['backfill'] : []),
    ]);
  }
});

test('completion thresholds accept positive whole numbers and reject invalid input', () => {
  assert.equal(parseChallengeThreshold(' 45 '), 45);
  for (const invalid of ['', '0', '-5', '2.5', '2e2', '9007199254740992'])
    assert.throws(() => parseChallengeThreshold(invalid), /positive whole number/);
});
