/**
 * Every warning about what the account uses at Cloudflare: Home reads a synthetic account whose use is given day by day,
 * on a clock that runs through a billing period, and says which allowance is used up, runs out or jumps.
 */
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import { GuardLevel } from '@ziyixi/proto/ops/v1/ops_pb';
import {
  act,
  expect,
  onCall,
  reply,
  serviceTest,
  type RawReply,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { RESOURCE_IDENTITIES } from '../worker/src/resource-identities.ts';
import { allHealthy, healthy, HOME, ready, round } from './support.ts';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** The day of the month a billing period of Workers Paid starts (dashboard/worker/src/time.ts). */
const PERIOD_STARTS = 24;

/** What Workers Paid includes a billing period, and Workers AI a day (dashboard/worker/src/limits.ts). */
const INCLUDED = {
  requests: 10_000_000,
  cpuMs: 30_000_000,
  rowsRead: 25_000_000_000,
  rowsWritten: 50_000_000,
  objectRequests: 1_000_000,
  objectGbSeconds: 400_000,
  classA: 1_000_000,
  classB: 10_000_000,
  neurons: 10_000,
};
/** Of Cloudflare's memory of an object, in GB: what a second of it counts. */
const OBJECT_GB = 0.128;

interface Account {
  /** The use of every line on a day (`2026-12-24`), as a part of its allowance. */
  use: (day: string) => number;
  /** Bytes by database, by bucket and of all objects. */
  databases: Readonly<Record<string, number>>;
  buckets: Readonly<Record<string, number>>;
  objects: number;
  /** The one Worker that answers requests, and the part of them that failed. */
  script: string;
  errors: number;
}

/** An account with next to no use. A store it does not name would keep its last size. */
const quiet = (): Account => ({
  use: () => 0.001,
  databases: { synthetic: 1 },
  buckets: { synthetic: 1 },
  objects: 1,
  script: 'synthetic-worker',
  errors: 0,
});

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10);

/** The days from `first` to `last`, both counted. */
function days(first: string, last: string): string[] {
  const out: string[] = [];
  for (let at = Date.parse(first); dayOf(at) <= last; at += DAY) out.push(dayOf(at));
  return out;
}

/** One answer of the analytics: each dataset a row with the use of its days. */
function analytics(account: Account, asked: Readonly<Record<'day' | 'month' | 'billingDay', string>>): object {
  const today = account.use(asked.day);
  const sum = (first: string): number => days(first, asked.day).reduce((total, day) => total + account.use(day), 0);
  const [period, month] = [sum(asked.billingDay), sum(asked.month)];
  const row = (use: object, dimensions = {}) => [{ sum: use, dimensions }];
  const script = { scriptName: account.script };
  const d1 = (part: number) => ({ rowsRead: part * INCLUDED.rowsRead, rowsWritten: part * INCLUDED.rowsWritten });
  const objects = (part: number) => ({
    ...d1(part),
    activeTime: (part * INCLUDED.objectGbSeconds * 1_000_000) / OBJECT_GB,
  });
  const operations = (part: number) => [
    { sum: { requests: part * INCLUDED.classA }, dimensions: { actionType: 'PutObject', bucketName: 'synthetic' } },
    { sum: { requests: part * INCLUDED.classB }, dimensions: { actionType: 'GetObject', bucketName: 'synthetic' } },
  ];
  const sizes = (stores: Readonly<Record<string, number>>, name: string, size: string) =>
    Object.entries(stores).map(([id, bytes]) => ({ max: { [size]: bytes }, dimensions: { [name]: id } }));
  const requests = today * INCLUDED.requests;
  const data = {
    workers: row({ requests, errors: requests * account.errors, subrequests: 0 }, script),
    workersMonth: row({ requests: period * INCLUDED.requests, cpuTimeUs: period * INCLUDED.cpuMs * 1000 }, script),
    d1: row(d1(today), { databaseId: 'synthetic' }),
    d1Month: row(d1(period), { databaseId: 'synthetic' }),
    d1s: sizes(account.databases, 'databaseId', 'databaseSizeBytes'),
    doInv: row({ requests: today * INCLUDED.objectRequests, errors: 0 }, { ...script, namespaceId: 'synthetic' }),
    doInvMonth: row({ requests: period * INCLUDED.objectRequests }, { ...script, namespaceId: 'synthetic' }),
    doPer: row(objects(today), { namespaceId: 'synthetic' }),
    doPerMonth: row(objects(period), { namespaceId: 'synthetic' }),
    doSto: [{ max: { storedBytes: account.objects } }],
    r2ops: operations(month),
    r2opsPaid: operations(period),
    r2sto: sizes(account.buckets, 'bucketName', 'payloadSize'),
    ai: row({ totalNeurons: today * INCLUDED.neurons }, { modelId: 'synthetic' }),
  };
  return { data: { viewer: { accounts: [data] } }, errors: null };
}

/** Home beside a synthetic account, which a test changes as it goes. */
async function watching(context: ServiceTestContext, account: Account): Promise<Watching> {
  allHealthy(context);
  onCall(context.mockHost('https://api.cloudflare.com', 'POST', '/client/v4/graphql')).willByDefault(
    act(({ body }) => {
      const { variables } = JSON.parse(Buffer.from(body).toString()) as { variables: Parameters<typeof analytics>[1] };
      return reply<unknown, RawReply>({ body: JSON.stringify(analytics(account, variables)) });
    }),
  );
  // The daily comparison of the account with the repository is another test's.
  const api = context.mockHost('https://api.cloudflare.com', 'GET', '/client/v4/*');
  onCall(api).willByDefault(reply<unknown, RawReply>({ status: 503, body: '{}' }));
  const service = await context.start({ env: { CF_ANALYTICS_TOKEN: 'synthetic_token' } });
  await ready(service);
  return new Watching(service);
}

class Watching {
  readonly #service: RunningService;
  #ahead = 0;

  constructor(service: RunningService) {
    this.#service = service;
  }

  /** Moves on to `at`, half an hour before which the last round ran, and runs a round there. */
  async roundAt(at: number): Promise<void> {
    const wait = at - (Date.now() + this.#ahead);
    this.#ahead += wait;
    await this.#service.advanceClock(wait);
    await this.#service.cron('*/30 * * * *');
  }

  async round(): Promise<void> {
    await round(this.#service);
    this.#ahead += HOUR / 2;
  }

  /** The owner's switch from the allowances of a day to those of Workers Paid. */
  async paid(): Promise<void> {
    const meta = (await this.#service.call(HOME, 'doc', 'meta')) as object;
    await this.#service.call(HOME, 'putDoc', 'meta', { ...meta, quota_plan: 'paid' }, Date.now());
  }

  /** The warnings about the account that the page shows, or those about one app. */
  async codes(of = 'cloudflare'): Promise<string[]> {
    const { attention } = await this.#service.client(DashboardUiService).getHomeView({ name: 'homeView' });
    const items = attention?.items ?? [];
    return items
      .filter(({ source }) => source === of)
      .map(({ code }) => code)
      .sort();
  }

  /** How much Home asks the apps to do: the level and its reason. */
  async guard(): Promise<{ level: GuardLevel; reason?: string | undefined } | undefined> {
    const { guard } = await this.#service.client(DashboardUiService).getOpsView({ name: 'opsView' });
    return guard?.desired;
  }
}

/** The start of the next billing period but one, so that no test runs near the start of this one. */
function nextPeriod(): number {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + (now.getUTCDate() >= PERIOD_STARTS ? 1 : 0), PERIOD_STARTS);
}

serviceTest('warns of each allowance that is nearly used up', async (context) => {
  const account = quiet();
  const home = await watching(context, account);
  await home.paid();
  await home.round();
  expect(await home.codes()).toEqual([]);
  account.use = (day) => (day === dayOf(Date.now() + HOUR) ? 0.9 : 0);
  account.databases = { synthetic: 9_500_000_000 };
  account.buckets = { synthetic: 9_500_000_000 };
  account.objects = 4_800_000_000;
  await home.round();
  expect(await home.codes()).toEqual([
    'ai_neurons_high',
    'd1_database_max_high',
    'd1_rows_read_high',
    'd1_rows_written_high',
    'd1_storage_high',
    'do_duration_high',
    'do_requests_high',
    'do_rows_read_high',
    'do_rows_written_high',
    'do_storage_high',
    'r2_class_a_high',
    'r2_class_b_high',
    'r2_storage_high',
    'workers_cpu_ms_high',
    'workers_requests_high',
  ]);
  Object.assign(account, quiet());
  await home.round();
  expect(await home.codes()).toEqual([]);
});

serviceTest('warns of each allowance that this pace uses up before the period ends', async (context) => {
  const account = quiet();
  const home = await watching(context, account);
  await home.paid();
  const start = nextPeriod();
  account.use = (day) => (day === dayOf(start) ? 0.5 : 0);
  await home.roundAt(start + 4 * DAY + 12 * HOUR);
  expect(await home.codes()).toEqual([
    'd1_rows_read_projected_high',
    'd1_rows_written_projected_high',
    'do_duration_projected_high',
    'do_requests_projected_high',
    'do_rows_read_projected_high',
    'do_rows_written_projected_high',
    'r2_class_a_projected_high',
    'r2_class_b_projected_high',
    'workers_cpu_ms_projected_high',
    'workers_requests_projected_high',
  ]);
});

serviceTest('warns of a day far above the usual, and of a week that uses the period up', async (context) => {
  const account = quiet();
  const home = await watching(context, account);
  await home.paid();
  const start = nextPeriod();
  const lateOn = (day: number): number => start + day * DAY + 23.75 * HOUR;
  // Four whole weeks before a day make its usual, and a day is judged once it is over.
  const HIGH_DAY = 29;
  account.use = (day) => (day === dayOf(lateOn(HIGH_DAY)) ? 0.1 : 0.01);
  for (let day = 0; day <= HIGH_DAY; day += 1) await home.roundAt(lateOn(day));
  expect(await home.codes()).toEqual([]);
  await home.roundAt(lateOn(HIGH_DAY + 1));
  expect(await home.codes()).toEqual([
    'ai_neurons_anomaly',
    'd1_rows_read_anomaly',
    'd1_rows_written_anomaly',
    'do_duration_anomaly',
    'do_requests_anomaly',
    'do_rows_read_anomaly',
    'do_rows_written_anomaly',
    'r2_class_a_anomaly',
    'r2_class_b_anomaly',
    'workers_cpu_ms_anomaly',
    'workers_requests_anomaly',
  ]);
  // From here on every day uses a twentieth of the period's allowance: it ends after twenty of its days.
  account.use = (day) => (day <= dayOf(lateOn(HIGH_DAY + 1)) ? 0.01 : 0.05);
  for (let day = HIGH_DAY + 2; day <= HIGH_DAY + 11; day += 1) await home.roundAt(lateOn(day));
  expect(await home.codes()).toEqual(
    expect.arrayContaining([
      'd1_rows_read_exhaustion',
      'd1_rows_written_exhaustion',
      'do_duration_exhaustion',
      'do_requests_exhaustion',
      'do_rows_read_exhaustion',
      'do_rows_written_exhaustion',
      'r2_class_a_exhaustion',
      'r2_class_b_exhaustion',
      'workers_cpu_ms_exhaustion',
      'workers_requests_exhaustion',
    ]),
  );
});

serviceTest('warns of one kind of object, one store and one unknown Worker by themselves', async (context) => {
  const account = quiet();
  const home = await watching(context, account);
  // A fifth of what the free plan allows a day, in one namespace.
  account.use = () => (0.2 * 13_000) / INCLUDED.objectGbSeconds;
  account.errors = 0.5;
  account.databases = { [RESOURCE_IDENTITIES['home-db'] ?? '']: 2_000_000_000 };
  account.buckets = { 'home-backups': 2_000_000_000 };
  await home.round();
  expect(await home.codes()).toEqual(
    expect.arrayContaining(['d1_store_over_limit', 'do_namespace_duration_high', 'error_rate', 'r2_store_over_limit']),
  );
});

serviceTest('says that an app answers part of its requests with errors', async (context) => {
  const address = onCall(context.mockHost('https://s.ziyixi.science', 'GET', '/robots.txt'));
  address.willByDefault(reply<unknown, RawReply>({ headers: { 'content-type': 'text/plain' }, body: '' }));
  const account = { ...quiet(), use: () => 0.01, script: 'links' };
  const home = await watching(context, account);
  await home.round();
  expect(await home.codes('links')).toEqual([]);
  account.errors = 0.5;
  await home.round();
  expect(await home.codes('links')).toEqual(['error_rate']);
  account.errors = 0;
  await home.round();
  expect(await home.codes('links')).toEqual([]);
});

serviceTest('asks the apps to do less once the free allowance of a day is nearly used up', async (context) => {
  const account = { ...quiet(), use: () => 0 };
  const home = await watching(context, account);
  onCall(context.binding('MAIL_HERO')).willByDefault(healthy('mail-hero', { capabilities: ['guard'] }));
  await home.round();
  expect(await home.guard()).toMatchObject({ level: GuardLevel.NORMAL });
  // Of 5,000,000 rows read a day.
  account.use = () => 4_900_000 / INCLUDED.rowsRead;
  await home.round();
  expect(await home.guard()).toMatchObject({ level: GuardLevel.SHED, reason: 'quota_d1_rows_read' });
});
