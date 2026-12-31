/**
 * Every error the server's report can raise, for Fleet and for the VPS apps it answers for: the report that says it
 * raises it, and the next healthy one takes it back.
 */
import type { HostReport } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';
import { expect, serviceTest } from '@ziyixi/service-test';
import { Observer, type Draft } from './report.ts';

type App = 'fleet' | 'newsletter' | 'codex-gateway';
type Report = Draft<HostReport>;
/** What a report says of a fault. It gets the observer for the times in it. */
type Fault = (report: Report, observer: Observer) => void;
type Newsletter = Report['newsletter'];
type Workload = NonNullable<NonNullable<Report['workload_inventory']>['workloads']>[number];
type Runtime = NonNullable<Report['runtime']>['workloads'][number];

const DAY = 24 * 60;
const REVISION = '1'.repeat(40);
const DIGEST = '2'.repeat(64);

const DAEMONS = [
  'daemon_k3s_inactive',
  'daemon_k3s_failed',
  'daemon_k3s_missing',
  'daemon_k3s_activating',
  'daemon_k3s_deactivating',
  'daemon_k3s_unknown',
  'daemon_cloudflared_inactive',
  'daemon_cloudflared_failed',
  'daemon_cloudflared_missing',
  'daemon_cloudflared_activating',
  'daemon_cloudflared_deactivating',
  'daemon_cloudflared_unknown',
  'daemon_ssh_inactive',
  'daemon_ssh_failed',
  'daemon_ssh_missing',
  'daemon_ssh_activating',
  'daemon_ssh_deactivating',
  'daemon_ssh_unknown',
];

const daemonFault = (code: string): [string, Fault] => {
  const [, name = '', state = ''] = code.split('_');
  return [
    code,
    (report) => {
      report.daemons = { ...report.daemons, [name]: { state } } as Report['daemons'];
    },
  ];
};

/** Writes `values` over what the healthy report says of the newsletter. */
const newsletter =
  (values: (observer: Observer) => Partial<Newsletter>): Fault =>
  (report, observer) => {
    Object.assign(report.newsletter, values(observer));
  };

/** The settings the newsletter says it reads, all well but for `values`. */
const config = (values: (observer: Observer) => Partial<NonNullable<Newsletter['config_sync']>>): Fault =>
  newsletter((observer) => ({
    config_sync: {
      active_revision: REVISION,
      active_digest: DIGEST,
      last_attempt_time: observer.ago(1),
      ...values(observer),
    },
  }));

/** Writes `values` over the running process of `app`. */
const runtime =
  (app: App, values: Partial<Runtime>): Fault =>
  (report) => {
    const found = report.runtime?.workloads.find(({ workload_key }) => workload_key === app);
    if (found === undefined) throw new Error(`the healthy report has no ${app}`);
    Object.assign(found, values);
  };

const released = (app: App): Fault => runtime(app, { process_state: 'starting' });

/** One Deployment or one scheduled job of `app` that is not well. */
const inventory =
  (kind: 'workloads' | 'jobs', app: string, values: Partial<Workload>): Fault =>
  (report) => {
    const row: Workload = { workload_key: 'sample', state: 'ready', readiness_probe: false, app, ...values };
    report.workload_inventory = { state: 'observed', [kind]: [row] };
  };

/** What Fleet reports of the workloads of any app, under the app they belong to. */
const workloadFaults = (app: string): Record<string, Fault> => ({
  workload_unready: inventory('workloads', app, { state: 'degraded' }),
  workload_job_failed: inventory('jobs', app, { state: 'degraded' }),
  workload_image_pull_failed: inventory('workloads', app, { image_pull_failed: true }),
});

const FAULTS: Readonly<Record<App, Readonly<Record<string, Fault>>>> = {
  fleet: {
    ...Object.fromEntries(DAEMONS.map(daemonFault)),
    ...workloadFaults('sample'),
    cluster_degraded: (report) => (report.cluster.state = 'degraded'),
    cluster_unavailable: (report) => (report.cluster.state = 'unavailable'),
    cluster_unknown: (report) => (report.cluster.state = 'unknown'),
    disk_high: (report) => (report.disk_used_percent = 95),
    memory_high: (report) => (report.memory_used_percent = 95),
    deployment_pending: released('newsletter'),
    host_component_outdated: (report) => (report.host_components = [{ component: 'k3s', state: 'outdated' }]),
    workload_inventory_incomplete: (report) => (report.workload_inventory = { state: 'truncated' }),
  },
  newsletter: {
    ...workloadFaults('newsletter'),
    deployment_pending: released('newsletter'),
    newsletter_unavailable: newsletter(() => ({ state: 'unavailable' })),
    newsletter_paused: newsletter(() => ({ drain_state: 'frozen' })),
    newsletter_delivery_overdue: newsletter((observer) => ({ latest_delivery_time: observer.ago(3 * DAY) })),
    newsletter_delivery_rejected: newsletter(() => ({ latest_delivery_state: 'rejected' })),
    newsletter_side_effect_unknown: newsletter(() => ({ unknown_count: 1 })),
    newsletter_unknown: newsletter(() => ({ unknown_count: 1 })),
    newsletter_config_failed: config(() => ({ error: 'CONFIG_FALLBACK_ACTIVE' })),
    newsletter_config_unobserved: (report) => {
      delete report.newsletter.config_sync;
    },
  },
  'codex-gateway': {
    ...workloadFaults('codex-gateway'),
    deployment_pending: released('codex-gateway'),
    codex_gateway_unavailable: runtime('codex-gateway', { health_state: 'unknown' }),
    codex_login_invalid: runtime('codex-gateway', { health_state: 'degraded' }),
  },
};

/** What a healthy server's report says of each app: these are no errors, but cards name them too. */
const WELL: Readonly<Record<App, readonly string[]>> = {
  fleet: [],
  newsletter: ['newsletter_config_current', 'newsletter_delivery_accepted'],
  'codex-gateway': [],
};

/** All three apps running, the newsletter delivered an hour ago with its settings current. */
const allWell: Fault = (report, observer) => {
  const [main] = report.runtime?.workloads ?? [];
  if (main === undefined || !report.runtime) throw new Error('the healthy report has no workload');
  const gateway = JSON.parse(JSON.stringify(main).replaceAll('newsletter', 'codex-gateway')) as Runtime;
  report.runtime.workloads = [gateway, main];
  newsletter(() => ({ latest_delivery_state: 'provider_accepted', latest_delivery_time: observer.ago(1) }))(
    report,
    observer,
  );
  config(() => ({}))(report, observer);
};

serviceTest('says when what failed had begun, so Home can tell a new failure from an old one', async ({ start }) => {
  const observer = new Observer(await start());
  const last = async (app: App, code: string) => (await observer.metrics(app, code))?.last_failure_ms;
  /** A job of every day that last looked at `look`, whose run of today stands so. */
  const daily = (look: string, run: object): Fault =>
    inventory('jobs', 'sample', {
      state: 'degraded',
      last_schedule_time: look,
      job: { name: 'jobs/sample', late: true, recent_runs: [{ name: 'operations/sample-1', kind: 'sample', ...run }] },
    });
  const said = (fault: Fault) =>
    observer.report((report) => {
      allWell(report, observer);
      fault(report, observer);
    });
  const times = { create_time: observer.ago(300), start_time: observer.ago(290) };
  const error = { reason: 'internal', retryable: true };

  // While its run is open the job tries again every hour, so its last try is the last failure.
  const tried = observer.ago(5);
  await said(daily(tried, { ...times, state: 'running', error }));
  expect(await last('fleet', 'workload_job_failed')).toBe(Date.parse(tried));
  // Given up: nothing is tried before the next day's run, whatever the looks in between say.
  await said(daily(tried, { ...times, state: 'failed', error: { ...error, retryable: false } }));
  expect(await last('fleet', 'workload_job_failed')).toBe(Date.parse(times.start_time));

  const refused = observer.ago(60);
  await said(newsletter(() => ({ latest_delivery_state: 'rejected', latest_delivery_time: refused })));
  expect(await last('newsletter', 'newsletter_delivery_rejected')).toBe(Date.parse(refused));
});

for (const app of ['fleet', 'newsletter', 'codex-gateway'] as const) {
  serviceTest(`says what the server's report says is wrong with ${app}, until a healthy one`, async ({ start }) => {
    const observer = new Observer(await start());
    for (const [code, fault] of Object.entries(FAULTS[app])) {
      const faulty = () =>
        observer.report((report) => {
          allWell(report, observer);
          fault(report, observer);
        });
      await faulty();
      // A rollout or a restart passes within the first ten minutes; the next report still says it.
      await observer.wait(9);
      await faulty();
      await observer.wait(2);
      expect(await observer.codes(app), `${code} on ${app}`).toContain(code);
      await observer.report((report) => {
        allWell(report, observer);
      });
      expect(await observer.codes(app), `after ${code} on ${app}`).toEqual(WELL[app]);
    }
  });

  serviceTest(`says that it hears nothing from the server ${app} runs on`, async ({ start }) => {
    const observer = new Observer(await start());
    expect(await observer.codes(app)).toEqual(['host_never_seen']);
    await observer.report((report) => {
      allWell(report, observer);
    });
    await observer.wait(15);
    expect(await observer.codes(app)).toEqual(['host_stale']);
    await observer.wait(15);
    expect(await observer.codes(app)).toEqual(['host_missing']);
  });
}
