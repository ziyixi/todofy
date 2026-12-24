/**
 * Home while the apps it watches, its own stores or Storage are silent, slow or wrong: the production bundle with its
 * real Durable Object, D1 and R2. Every app of app.toml's `[[dependencies]]` takes its turn, a new one by itself.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import {
  act,
  blackhole,
  delay,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  waitFor,
  type Action,
  type BindingCall,
  type Dependency,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

const MINUTE = 60_000;
const ROUND = 30 * MINUTE;
const TICKED = /"event":"tick","ran":true/u;

/** The dependencies whose state Home reads on every round, and the app each one answers for. */
const apps = ({ dependencies }: ServiceTestContext): { readonly app: string; readonly binding: string }[] =>
  dependencies
    .filter(({ service }) => service === 'ops.v1.OpsService')
    .map(({ id, name }: Dependency) => ({ app: id.replaceAll('_', '-'), binding: name }));

/** A healthy app's answers: its state, nothing deferred, and no canary under way. */
const healthy = (app: string): Action<BindingCall, unknown> =>
  act(({ method }) =>
    method === 'status'
      ? reply({
          version: 'ops-v1',
          app,
          generated_at: new Date().toISOString(),
          health: 'ok',
          modes: { maintenance: false },
          guard: { level: 'normal', reason: null, until: null, set_at: null, deferred: [] },
          signals: [],
          counters: {},
          last_backup_at: null,
          ui_url: `https://${app}.example.com/`,
          capabilities: [],
        })
      : fail('unavailable'),
  );

/** Every app healthy, the website never synced and Storage taking copies, until a test says otherwise. */
function allHealthy(context: ServiceTestContext): void {
  for (const { app, binding } of apps(context)) onCall(context.binding(binding)).willByDefault(healthy(app));
  onCall(context.binding('WEBSITE_SYNC')).willByDefault(fail('unavailable'));
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
}

/** The first scheduled tick arms recovery, even when there is nothing to pull. Access is tested separately. */
async function ready(service: RunningService): Promise<void> {
  await service.cron('*/30 * * * *');
  await waitFor(
    async () => {
      await service.advanceClock(1000);
      await service.call({ binding: 'HOME', object: 'home-v1' }, 'view', 'home', false, null);
    },
    { timeout: 10_000 },
  );
}

/** One round, as the cron trigger runs it half an hour after the one before. */
async function round(service: RunningService): Promise<void> {
  await service.advanceClock(ROUND);
  await service.cron('*/30 * * * *');
}

/** What the last round found, by app: no error, or its code. */
async function errors(service: RunningService): Promise<Record<string, string | undefined>> {
  const { apps: read } = await service.client(DashboardUiService).getOpsView({ name: 'opsView' });
  return Object.fromEntries(read.map(({ entry, error }) => [entry, error]));
}

serviceTest('gives a silent, slow, failing or lying app a state of its own, and no other app', async (context) => {
  allHealthy(context);
  const service = await context.start({ timeScale: 0.1 });
  await ready(service);
  /** What an app does in one round, and the error Home shows for it. */
  const faults: readonly ((app: string) => readonly [Action<BindingCall, unknown>, string?])[] = [
    (app) => [delay(200, healthy(app))],
    () => [blackhole(), 'timeout'],
    () => [fail('a stack trace'), 'unavailable'],
    () => [reply('<html>not the answer</html>'), 'invalid_output'],
    () => [reply({ version: 'ops-v9' }), 'invalid_output'],
    () => [healthy('someone-else'), 'invalid_output'],
  ];
  for (const turn of faults.keys()) {
    const expected: Record<string, string | undefined> = {};
    for (const [index, { app, binding }] of apps(context).entries()) {
      const fault = faults[(index + turn) % faults.length] ?? (() => [blackhole()]);
      const [action, error] = fault(app);
      onCall(context.binding(binding)).willByDefault(action);
      expected[app] = error;
    }
    await round(service);
    expect(await errors(service)).toEqual(expected);
  }
  await service.logged(TICKED, faults.length);
});

serviceTest('ends a round in which nothing answers, within its budget of calls', async (context) => {
  const outside = [
    context.mockHost('https://api.cloudflare.com', 'GET', '/*'),
    context.mockHost('https://api.cloudflare.com', 'POST', '/*'),
    context.mockHost('https://api.github.com', 'GET', '/*'),
  ];
  for (const host of outside) onCall(host).willByDefault(blackhole());
  const workers = context.dependencies.filter(({ via }) => via === 'binding').map(({ name }) => context.binding(name));
  allHealthy(context);
  const token = 'synthetic_token';
  const service = await context.start({
    timeScale: 0.02,
    env: { CF_ANALYTICS_TOKEN: token, GITHUB_ACTIONS_TOKEN: token },
  });
  await ready(service);
  for (const worker of workers) onCall(worker).willByDefault(blackhole());
  // From 16:00 on everything a round may do is due: the day's canaries, and the day's look at the configuration.
  await service.advanceClock(untilUtc('16:00'));
  const calls = () => [workers, outside].map((mocks) => mocks.reduce((sum, mock) => sum + mock.calls.length, 0));
  let [others = 0, internet = 0] = calls();
  for (const turn of [1, 2, 3]) {
    await round(service);
    await service.logged(TICKED, turn);
    const [othersNow = 0, internetNow = 0] = calls();
    expect(othersNow - others).toBeLessThanOrEqual(30);
    expect(othersNow - others + internetNow - internet).toBeLessThanOrEqual(60);
    [others, internet] = [othersNow, internetNow];
  }
  for (const mock of [...workers.slice(0, 3), ...outside]) expect(mock.calls.length).toBeGreaterThan(0);
  expect((await service.fetch('/')).status).toBe(200);
});

for (const store of ['BACKUPS', 'BACKUP_COPIES'])
  serviceTest(`a new Home stays empty while ${store} has not answered the initial check`, async (context) => {
    allHealthy(context);
    expectCall(context.binding(store)).willRepeatedly(blackhole());
    const service = await context.start({ timeScale: 0.02 });
    await round(service);
    await context.binding(store).called();
    const page = await service.fetch('/api/v1/homeView');
    expect(page.status).toBe(400);
    expect(await page.text()).toContain('RESTORE_RUNNING');
    await service.logged(/"event":"tick","ran":false,"restore":"unfinished"/u);
  });

for (const store of ['BACKUPS', 'BACKUP_COPIES', 'DB'])
  serviceTest(`goes on with its rounds and its pages while ${store} never answers`, async (context) => {
    allHealthy(context);
    const service = await context.start({ timeScale: 0.02 });
    await ready(service);
    const calls = context.binding(store).calls.length;
    expectCall(context.binding(store)).willRepeatedly(blackhole());
    await round(service);
    // The first check skipped an empty store. With the first round saved, cross its next daily backup slot.
    if (store !== 'DB') await service.advanceClock(24 * 60 * MINUTE);
    await context.binding(store).called(calls + 1);
    expect((await service.fetch('/api/v1/homeView')).status).toBe(200);
    await round(service);
    await service.logged(TICKED, 2);
  });

serviceTest('says in time that the assistant’s records and the requests are away, and only there', async (context) => {
  allHealthy(context);
  for (const name of ['ASSISTANT_RECORDS', 'TRACES']) expectCall(context.binding(name)).willRepeatedly(blackhole());
  const service = await context.start({ timeScale: 0.05 });
  await ready(service);
  const home = service.client(DashboardUiService);
  // Expected all at once: a page refused before its turn would be a rejection nobody handles.
  await Promise.all(
    [
      home.getSchedulesView({ name: 'schedulesView' }),
      home.getRequestCounts({ name: 'requestCounts' }),
      home.listRequests({}),
    ].map((page) => expect(page).rejects.toMatchObject({ status: { reason: 'UNAVAILABLE' } })),
  );
  expect((await home.getHomeView({ name: 'homeView' })).name).toBe('homeView');
});

serviceTest('asks the website for one sync when its answer was lost, and learns of it later', async (context) => {
  allHealthy(context);
  const relay = context.binding('WEBSITE_SYNC');
  const sent = expectCall(relay, { method: 'requestSync' }).times(1).willOnce(blackhole());
  const service = await context.start({ timeScale: 0.05 });
  await ready(service);
  const requestId = crypto.randomUUID();
  const ask = () => service.client(DashboardUiService).requestWebsiteSync({ name: 'websiteSync', requestId });
  expect((await ask()).request).toMatchObject({ errorCode: 'timeout' });
  expectCall(relay, { method: 'getSyncRequest' }).willOnce(reply({ request_id: requestId, state: 'pending' }));
  expect((await ask()).request?.requestId).toBe(requestId);
  expect(sent.calls).toBe(1);
});

/** The synthetic ops policy, approved, with a scheduled task for Home to start; compiled as the generator does. */
function approvedPolicy(): string {
  const file = new URL('../worker/test/fixtures/ops-policy.json', import.meta.url);
  const { ops, policy, reserved_apps } = JSON.parse(readFileSync(file, 'utf8')) as {
    readonly ops: unknown;
    readonly policy: { readonly fix_run: object };
    readonly reserved_apps: unknown;
  };
  const fix_run = { ...policy.fix_run, wake_task: 'trig_synthetic01' };
  const body = { ops, policy: { ...policy, fix_run }, reserved_apps };
  const end = { status: 'approved', version: 1 };
  const sha256 = createHash('sha256')
    .update(JSON.stringify({ ...body, ...end }))
    .digest('hex');
  return JSON.stringify({ ...body, sha256, ...end });
}

serviceTest('opens repair_unanswered once Home called the repair run twice and nobody came', async (context) => {
  allHealthy(context);
  const task = context.mockHost('https://api.anthropic.com', 'POST', '/v1/claude_code/routines/trig_synthetic01/fire');
  onCall(task).willByDefault(reply<unknown, RawReply>({ status: 200 }));
  const service = await context.start({ timeScale: 0.1, env: { REPAIR_WAKE_TOKEN: 'synthetic_repair_wake_token' } });
  await service.sql('DB', "INSERT INTO settings VALUES ('ops_policy', ?, 'synthetic', 0)", approvedPolicy());
  await ready(service);
  // The owner raised the agent's switch on Home, which takes their passkey.
  const raised = { value: 'allow_t1', at: Date.now(), via: 'home', reason: 'synthetic' };
  const home = { binding: 'HOME', object: 'home-v1' };
  await service.call(home, 'putDoc', 'ops_switches', { agent_mode: raised }, Date.now());
  const open = async () => (await service.client(DashboardUiService).listOpsItems({})).opsItems.map(({ code }) => code);

  // A new key is tried once with nothing to repair, and a second time when no run came.
  await round(service);
  await service.advanceClock(MINUTE);
  await task.called();
  expect(await open()).not.toContain('repair_unanswered');
  await service.advanceClock(15 * MINUTE);
  await task.called(2);
  // The card waits half an hour before it takes the error as real.
  await round(service);
  await round(service);
  expect(await open()).toContain('repair_unanswered');
  expect(task.calls).toHaveLength(2);
});

programsFaults(
  'HomeUiApi',
  DashboardUiService,
  {
    ready,
    read: (api) => api.getHomeView({ name: 'homeView' }),
    change: (api) => api.refreshHomeView({ name: 'homeView' }),
  },
  allHealthy,
);
loginFaults('https://home.ziyixi.science/api/v1/homeView', allHealthy, ready);
backupFaults({
  others: allHealthy,
  ready,
  asked: round,
  fill: (service) => service.client(DashboardUiService).getHomeView({ name: 'homeView' }),
});
