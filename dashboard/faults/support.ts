/** Home as every fault test here starts it: the apps it watches healthy, and its rounds run by hand. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DashboardUiService } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import {
  act,
  expect,
  fail,
  onCall,
  reply,
  waitFor,
  type Action,
  type BindingCall,
  type Dependency,
  type RunningService,
  type ServiceTestContext,
} from '@ziyixi/service-test';
import { fakeBackupCopies } from '@ziyixi/service-test/storage';

export const MINUTE = 60_000;
export const ROUND = 30 * MINUTE;
/** Its one Durable Object. */
export const HOME = { binding: 'HOME', object: 'home-v1' };

/** The dependencies whose state Home reads on every round, and the app each one answers for. */
export const apps = ({ dependencies }: ServiceTestContext): { readonly app: string; readonly binding: string }[] =>
  dependencies
    .filter(({ service }) => service === 'ops.v1.OpsService')
    .map(({ id, name }: Dependency) => ({ app: id.replaceAll('_', '-'), binding: name }));

/** A healthy app's answers: its state with `values` over it, and `answers` by method; any other method fails. */
export const healthy = (
  app: string,
  values: Readonly<Record<string, unknown>> = {},
  answers: Readonly<Record<string, Action<BindingCall, unknown>>> = {},
): Action<BindingCall, unknown> =>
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
          ...values,
        })
      : (answers[method] ?? fail('unavailable')),
  );

/** Every app healthy, the website never synced and Storage taking copies, until a test says otherwise. */
export function allHealthy(context: ServiceTestContext): void {
  for (const { app, binding } of apps(context)) onCall(context.binding(binding)).willByDefault(healthy(app));
  onCall(context.binding('WEBSITE_SYNC')).willByDefault(fail('unavailable'));
  fakeBackupCopies(context.binding('BACKUP_COPIES'));
}

/** The first scheduled tick arms recovery, even when there is nothing to pull. Access is tested separately. */
export async function ready(service: RunningService): Promise<void> {
  await service.cron('*/30 * * * *');
  await waitFor(
    async () => {
      await service.advanceClock(1000);
      await service.call(HOME, 'view', 'home', false, null);
    },
    { timeout: 10_000 },
  );
}

/** One round, as the cron trigger runs it half an hour after the one before. */
export async function round(service: RunningService): Promise<void> {
  await service.advanceClock(ROUND);
  await service.cron('*/30 * * * *');
}

/**
 * Every error Home shows, as `<source>/<code>`: on its page, at a stage of a flow (`stage/<reason>`), and in the list of
 * what it works on.
 */
export async function errors(service: RunningService): Promise<string[]> {
  const home = service.client(DashboardUiService);
  const { attention } = await home.getHomeView({ name: 'homeView' });
  const shown = [...(attention?.items ?? []), ...(attention?.info ?? [])].map(
    ({ source, code }) => `${source}/${code}`,
  );
  const { flows } = await home.getFlowsView({ name: 'flowsView' });
  const stages = flows.flatMap((flow) => flow.stages.map(({ reason }) => `stage/${reason ?? 'ok'}`));
  const listed: string[] = [];
  let pageToken = '';
  do {
    const page = await home.listOpsItems({ pageToken });
    listed.push(...page.opsItems.map(({ app, code }) => `${app}/${code}`));
    pageToken = page.nextPageToken;
  } while (pageToken !== '');
  return [...new Set([...shown, ...stages, ...listed])].sort();
}

/** Runs rounds until Home shows every one of `wanted`, at most `rounds`: an error may have to last before it counts. */
export async function shows(service: RunningService, wanted: readonly string[], rounds = 4): Promise<void> {
  let found: string[] = [];
  for (let count = 0; count < rounds && !wanted.every((error) => found.includes(error)); count += 1) {
    await round(service);
    found = await errors(service);
  }
  expect(found).toEqual(expect.arrayContaining([...wanted]));
}

type Policy = Readonly<Record<string, object>>;

/** The keys of every object in order, as the generator writes them. */
const inOrder = (_key: string, value: unknown): unknown =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
    : value;

/** The synthetic ops policy with `change` made to it, approved; compiled as the generator does. */
export function approvedPolicy(change: (policy: Policy) => object = (policy) => policy): string {
  const file = new URL('../worker/test/fixtures/ops-policy.json', import.meta.url);
  const { ops, policy, reserved_apps } = JSON.parse(readFileSync(file, 'utf8')) as {
    readonly ops: unknown;
    readonly policy: Policy;
    readonly reserved_apps: unknown;
  };
  const body = { ops, policy: change(policy), reserved_apps };
  const end = { status: 'approved', version: 1 };
  const sha256 = createHash('sha256')
    .update(JSON.stringify({ ...body, ...end }, inOrder))
    .digest('hex');
  return JSON.stringify({ ...body, sha256, ...end }, inOrder);
}

/** Publishes `body` as Home's ops policy, as the Settings workflow does: version `published` of it. */
export const publishPolicy = (service: RunningService, body: string, published = 0): Promise<unknown> =>
  service.sql(
    'DB',
    "INSERT OR REPLACE INTO settings VALUES ('ops_policy', ?, ?, ?)",
    body,
    `v${String(published)}`,
    published,
  );
