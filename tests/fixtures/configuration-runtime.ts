import { initialWizard } from '../../src/modules/workspace-foundation/configuration-wizard/model.ts';
import { configurationDraftSchema } from '../../src/modules/workspace-foundation/configuration-wizard/repository.ts';
import { createWorkspaceContextProvider } from '../../src/modules/workspace-foundation/context.ts';
import { manualFixture } from './manual-entry.ts';

export type ConfigurationListener = (args: Record<string, unknown>) => Promise<void>;
/** Small in-memory ports for Slack orchestration tests; persistence guarantees use real MongoDB separately. */
export async function configurationRuntimeFixture() {
  const f = manualFixture(),
    listeners = new Map<string, ConfigurationListener>(),
    calls: string[] = [],
    updates: unknown[] = [],
    published: unknown[] = [],
    acknowledged: unknown[] = [];
  let admin = true,
    member = true,
    hasView = true,
    remoteFailure = false,
    saveFailure = '';
  let draft = configurationDraftSchema.parse({
    ...initialWizard(
      {
        configuration: f.config,
        seasons: [
          {
            id: crypto.randomUUID(),
            selector: 'winter',
            label: 'Winter',
            startDate: '2026-11-01',
            endDate: '2026-12-31',
            locked: false,
            version: 1,
          },
        ],
        scoringReadOnly: false,
      },
      f.config,
    ),
    _id: crypto.randomUUID(),
    teamId: 'TONE',
    regionId: f.config.regionId,
    actorUserId: 'UADMIN',
    version: 1,
    status: 'editing',
    viewId: 'VONE',
    expiresAt: new Date(Date.now() + 3600000),
  });
  const db = {
    collection: (name: string) => ({
      findOne: async (filter: Record<string, unknown>) => {
        if (name === 'installations')
          return {
            _id: 'TONE',
            teamId: 'TONE',
            appId: 'AAPP',
            installerUserId: 'UADMIN',
            active: true,
            botToken: {},
          };
        if (name === 'regions')
          return {
            _id: 'TONE',
            teamId: 'TONE',
            regionId: f.config.regionId,
            adminUserIds: [admin ? 'UADMIN' : 'UOTHER'],
          };
        if (name === 'configurationDrafts')
          return filter.teamId === draft.teamId &&
            filter.regionId === draft.regionId &&
            filter._id === draft._id &&
            (!filter.operationKey || filter.operationKey === draft.operationKey)
            ? structuredClone(draft)
            : null;
        return null;
      },
      updateOne: async () => ({ matchedCount: 1 }),
      replaceOne: async (filter: Record<string, unknown>, after: typeof draft) => {
        if (filter.version !== draft.version || filter.status !== draft.status)
          return { matchedCount: 0 };
        draft = structuredClone(after);
        return { matchedCount: 1 };
      },
    }),
  };
  const contexts = createWorkspaceContextProvider(db as never, {} as never, 'AAPP');
  const context = await contexts.resolveWorkspaceContext({
    teamId: 'TONE',
    actorUserId: 'UADMIN',
    appId: 'AAPP',
  });
  const boundary = {
    ...contexts,
    withAdminCommit: async <T>(_context: unknown, action: (session: never) => Promise<T>) => {
      calls.push('transaction');
      return action({} as never);
    },
  };
  const client = {
    users: {
      info: async ({ user }: { user: string }) => ({
        ok: true,
        user: { id: user, team_id: 'TONE', deleted: !member, is_bot: false, is_app_user: false },
      }),
    },
    views: {
      open: async () => {
        calls.push('open');
        return { view: hasView ? { id: 'VONE' } : undefined };
      },
      update: async (args: unknown) => {
        calls.push('update');
        if (remoteFailure) throw new Error('NETWORK');
        updates.push(args);
      },
      publish: async (args: unknown) => {
        calls.push('publish');
        if (remoteFailure) throw new Error('NETWORK');
        published.push(args);
      },
    },
  };
  const app = {
    client,
    logger: { info: () => calls.push('info') },
    options: (key: string, handler: ConfigurationListener) => listeners.set(key, handler),
    event: (key: string, handler: ConfigurationListener) => listeners.set(key, handler),
    action: (key: string | RegExp, handler: ConfigurationListener) =>
      listeners.set(
        typeof key === 'string'
          ? key
          : key.source.includes('yeti_setup_')
            ? 'yeti_setup_open'
            : 'wizard-action',
        handler,
      ),
    view: (key: string | { callback_id: string; type: string }, handler: ConfigurationListener) =>
      listeners.set(typeof key === 'string' ? key : `${key.callback_id}:${key.type}`, handler),
  };
  const wizard = {
    regionSuggestions: async () => {
      await contexts.requireAdmin(context);
      if (saveFailure) throw new Error(saveFailure);
      return [{ id: 10, name: 'Official Region' }];
    },
    latest: async () => draft,
    open: async () => {
      calls.push('draft-open');
      return draft;
    },
    get: async () => {
      await contexts.requireAdmin(context);
      return draft;
    },
    attach: async () => {
      calls.push('attach');
      return draft;
    },
    change: async () => {
      calls.push('change');
      if (saveFailure) throw new Error(saveFailure);
      return draft;
    },
    queue: async () => {
      calls.push('queue');
      draft = { ...draft, status: 'queued', version: draft.version + 1 };
      return draft;
    },
    cancel: async (...args: unknown[]) => {
      calls.push('cancel');
      acknowledged.push(args);
    },
  };
  const configuration = {
    getSetupStatus: async () => ({ ready: true, missingSettings: [] }),
    getSuggestedSetup: () => f.config,
  };
  const backend = {
    load: async () => ({ configuration: f.config, seasons: [], scoringReadOnly: false }),
    prepare: async (_c: unknown, input: typeof f.config) => {
      calls.push('prepare');
      return input;
    },
    save: async () => {
      calls.push('save');
      if (saveFailure) throw new Error(saveFailure);
    },
  };
  const tenantSlack = {
    channels: async () => ({}) as never,
    token: async (team: string) => {
      assertTeam(team);
      return 'xoxb-fixture';
    },
  };
  function assertTeam(team: string) {
    if (team !== 'TONE') throw new Error('Wrong tenant');
  }
  const job = () => ({
    teamId: draft.teamId,
    regionId: draft.regionId,
    payloadRef: draft._id,
    operationKey: draft.operationKey,
  });
  const body = () => ({
    team_id: 'TONE',
    team: { id: 'TONE' },
    user: { id: 'UADMIN' },
    trigger_id: 'trigger',
    actions: [{ action_id: 'wizard_next' }],
    view: {
      id: 'VONE',
      hash: 'hash',
      private_metadata: JSON.stringify({ id: draft._id, version: draft.version }),
      state: { values: {} },
    },
  });
  const run = async (key: string, args: Record<string, unknown> = {}) => {
    const handler = listeners.get(key);
    if (!handler) throw new Error(`Missing ${key}`);
    await handler({
      ack: async (value: unknown) => {
        calls.push('ack');
        acknowledged.push(value);
      },
      body: body(),
      view: body().view,
      event: { tab: 'home', user: 'UADMIN' },
      client,
      ...args,
    });
  };
  return {
    app,
    db,
    contexts: boundary,
    context,
    configuration,
    backend,
    wizard,
    tenantSlack,
    listeners,
    calls,
    updates,
    published,
    acknowledged,
    body,
    run,
    job,
    get draft() {
      return draft;
    },
    setDraft(value: Partial<typeof draft>) {
      draft = { ...draft, ...value };
    },
    deny() {
      admin = false;
    },
    ineligible() {
      member = false;
    },
    noView() {
      hasView = false;
    },
    remoteFail() {
      remoteFailure = true;
    },
    failure(code: string) {
      saveFailure = code;
    },
  };
}
