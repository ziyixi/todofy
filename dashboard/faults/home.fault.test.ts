/**
 * Home while the apps it watches, its own stores or Storage are silent, slow or wrong: the production bundle with its
 * real Durable Object, D1 and R2. Every app of app.toml's `[[dependencies]]` takes its turn, a new one by itself.
 */
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import {
  blackhole,
  delay,
  expect,
  expectCall,
  fail,
  onCall,
  reply,
  serviceTest,
  untilUtc,
  type Action,
  type BindingCall,
  type RawReply,
  type RunningService,
} from '@ziyixi/service-test';
import { backupFaults } from '@ziyixi/service-test/backup';
import { loginFaults } from '@ziyixi/service-test/login';
import { programsFaults } from '@ziyixi/service-test/programs';
import { allHealthy, approvedPolicy, apps, healthy, HOME, MINUTE, publishPolicy, ready, round } from './support.ts';

const TICKED = /"event":"tick","ran":true/u;

/** An approved policy with a scheduled task for Home to start. */
const wakingPolicy = (): string =>
  approvedPolicy((policy) => ({ ...policy, fix_run: { ...policy['fix_run'], wake_task: 'trig_synthetic01' } }));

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

serviceTest('says when it last finished a round, and wakes the repair run once it finishes none', async (context) => {
  allHealthy(context);
  const task = context.mockHost('https://api.anthropic.com', 'POST', '/v1/claude_code/routines/trig_synthetic01/fire');
  onCall(task).willByDefault(reply<unknown, RawReply>({ status: 200 }));
  const service = await context.start({ env: { REPAIR_WAKE_TOKEN: 'synthetic_repair_wake_token' } });
  await ready(service);
  const stamp = async () => (await service.sql('DB', "SELECT updated_ms FROM settings WHERE name = 'home_round'"))[0];
  await round(service);
  const first = await stamp();
  expect(first).toMatchObject({ updated_ms: expect.any(Number) as number });
  await round(service);
  const second = await stamp();
  expect(Number(second?.updated_ms)).toBeGreaterThan(Number(first?.updated_ms));

  // A silent app whose last state the code cannot read: no round gets to its end from now on.
  onCall(context.binding('MAIL_HERO')).willByDefault(fail('unavailable'));
  const unreadable = { checked_at: Date.now(), ok: true, error: null, consecutive_failures: 0, status: {} };
  await service.call(HOME, 'putDoc', 'status:mail-hero', unreadable, Date.now());
  await publishPolicy(service, wakingPolicy());
  const calls = task.calls.length;
  for (let failed = 1; failed <= 3; failed += 1) await round(service);
  expect(await stamp()).toEqual(second);
  expect(task.calls).toHaveLength(calls);
  // Two hours after the last good round, by the cron handler outside the object that fails.
  await round(service);
  expect(task.calls).toHaveLength(calls + 1);
  await service.logged(/"event":"home_down","outcome":"woken"/u);
  // Not again half an hour later: the run has six hours.
  await round(service);
  await service.logged(/"event":"home_down","outcome":"waits"/u);
  expect(task.calls).toHaveLength(calls + 1);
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

serviceTest('opens repair_unanswered once Home called the repair run twice and nobody came', async (context) => {
  allHealthy(context);
  const task = context.mockHost('https://api.anthropic.com', 'POST', '/v1/claude_code/routines/trig_synthetic01/fire');
  onCall(task).willByDefault(reply<unknown, RawReply>({ status: 200 }));
  const service = await context.start({ timeScale: 0.1, env: { REPAIR_WAKE_TOKEN: 'synthetic_repair_wake_token' } });
  await publishPolicy(service, wakingPolicy());
  await ready(service);
  // The owner raised the agent's switch on Home, which takes their passkey.
  const raised = { value: 'allow_t1', at: Date.now(), via: 'home', reason: 'synthetic' };
  await service.call(HOME, 'putDoc', 'ops_switches', { agent_mode: raised }, Date.now());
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
