/**
 * HomeState's second copy (src/backup.ts, @ziyixi/backup-kit's host) from its own Alarm in workerd: the real HomeState
 * (its probe, test/stubs/home-queue-probe.js, whose Alarm runs at pinned instants), its local bucket, and Storage's
 * BackupObjects faked behind a real service binding with Home's props (harness option `copies`). After the backup's last
 * step the Alarm copies the backup's parts in the manifest's order and the manifest last, byte for byte, at most
 * OBJECTS_PER_STEP an invocation; nothing while a restore is unfinished; the next day's backup in turn, the first never
 * again; and GetBackupStatus and GetBackupOverview answer the copy. What a copy does with lost answers, existing keys and
 * a key with other bytes is tested with @ziyixi/backup-copy. Synthetic data only.
 */
import { BackupStatusSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import { BackupOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_pb';
import type { BackupOverview } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { JobOverviewSchema } from '@ziyixi/proto/dashboard/ui/v1/job_overview_pb';
import type { JobOverview } from '@ziyixi/proto/dashboard/ui/v1/job_overview_wire';
import type { OpsReportItem } from '@ziyixi/proto/ops/v1/ops_wire';
import type { Miniflare } from 'miniflare';
import { afterEach, describe, expect, it } from 'vitest';
import { expectWire } from '../wire-conformance.ts';
import { answerProbes, PATHS, startFlows, type FlowHarness } from './flows.ts';
import { HOME_COPY_PROPS, type QueueProbe } from './harness.ts';

/**
 * @ziyixi/backup-copy's bound and its fake's view (GET /state), pinned here: the library names Workers types, which this
 * Node suite does not type-check against (runtime/tsconfig.json).
 */
const OBJECTS_PER_STEP = 10;
interface FakeState {
  readonly calls: readonly {
    readonly method: 'create' | 'stat' | 'list';
    readonly key: string;
    readonly props: unknown;
  }[];
  readonly objects: readonly { readonly key: string; readonly size_bytes: number; readonly content_hash: string }[];
}
/** Instants after any wall clock this suite runs on (so the Alarm the object arms is the one it computed); not 05:47. */
const T = Date.parse('2030-01-01T12:00:00Z');
const MIN = 60_000;
/** The next day's backup slot (src/backup.ts runs at 05:47 UTC). */
const NEXT_SLOT = Date.parse('2030-01-02T05:47:00Z');
const MANIFEST = 'manifest.json';

type Bucket = Awaited<ReturnType<Miniflare['getR2Bucket']>>;
interface Manifest {
  tables: { name: string; parts: { key: string }[] }[];
  excluded: { tables: string[] };
}

let h: FlowHarness | undefined;
afterEach(async () => {
  await h?.dispose();
  h = undefined;
});

/** Home with its bucket and the fake BackupObjects, and nothing in it yet. */
async function open(): Promise<{ flows: FlowHarness; home: QueueProbe }> {
  const flows = await startFlows({
    queueProbe: true,
    backups: true,
    copies: true,
    bindings: { CANARY_UTC_HOUR: '23', DEV_NOW: new Date(T).toISOString() },
  });
  h = flows;
  answerProbes(flows);
  return { flows, home: await flows.queue() };
}

/** The same with rows: a tick read every app. */
async function start(): Promise<{ flows: FlowHarness; home: QueueProbe; bucket: Bucket }> {
  const { flows, home } = await open();
  // Not a new Home: it looks for no backup to restore (runtime/backup.test.ts has one that does).
  await home.probeKv('restore_checked', { done: true });
  await flows.tick(T);
  return { flows, home, bucket: await flows.mf.getR2Bucket('BACKUPS', 'home') };
}

async function fake(flows: FlowHarness): Promise<FakeState> {
  return (await flows.storage('/state')).json() as Promise<FakeState>;
}
const creates = async (flows: FlowHarness) => (await fake(flows)).calls.filter((call) => call.method === 'create');

/** The newest complete backup's prefix and the keys of its parts, in the manifest's order. */
async function newest(bucket: Bucket): Promise<{ prefix: string; manifest: Manifest; parts: string[] }> {
  const latest = (await (await bucket.get('latest.json'))?.json()) as { key: string } | undefined;
  if (!latest) throw new Error('No complete backup');
  const manifest = (await (await bucket.get(`${latest.key}${MANIFEST}`))?.json()) as Manifest | undefined;
  if (!manifest) throw new Error('No manifest');
  return {
    prefix: latest.key,
    manifest,
    parts: manifest.tables.flatMap((table) => table.parts.map((part) => part.key)),
  };
}

/** Alarms a second apart from `at` until `done` holds; answers the next instant and each Alarm's creates. */
async function alarms(
  flows: FlowHarness,
  home: QueueProbe,
  at: number,
  done: () => Promise<boolean>,
): Promise<{ at: number; perAlarm: number[] }> {
  const perAlarm: number[] = [];
  for (let step = 0; step < 40; step++) {
    if (await done()) return { at, perAlarm };
    const before = (await creates(flows)).length;
    await home.probeAlarm(at);
    perAlarm.push((await creates(flows)).length - before);
    at += 1000;
  }
  throw new Error('The Alarm did not get there');
}

/** An owner API read through the loopback dev bypass, checked against dashboard.ui.v1. */
async function read<T>(flows: FlowHarness, path: string, schema: Parameters<typeof expectWire>[0]): Promise<T> {
  const response = await flows.fetch(path);
  expect(response.status, path).toBe(200);
  return JSON.parse(expectWire(schema, await response.text())) as T;
}

const digest = async (home: QueueProbe) =>
  ((await home.probeDoc<{ items: OpsReportItem[] }>('digest'))?.items ?? []).map(
    (item) => `${item.source}:${item.code}`,
  );

describe("HomeState's second copy", () => {
  it('copies the newest backup from the Alarm after its last step: its parts in order, then its manifest, a bounded number an Alarm', async () => {
    const { flows, home, bucket } = await start();
    // The backup's steps, then the copy's: the step after the backup's last starts the job, which calls nothing.
    let at = (await alarms(flows, home, T + 1000, async () => (await bucket.get('latest.json')) !== null)).at;
    const { prefix, manifest, parts } = await newest(bucket);
    expect(await creates(flows)).toEqual([]);
    const expected = [...parts, `${prefix}${MANIFEST}`];
    const copied = await alarms(flows, home, at, async () =>
      (await fake(flows)).objects.some((object) => object.key === `${prefix}${MANIFEST}`),
    );
    at = copied.at;
    expect(Math.max(...copied.perAlarm)).toBeLessThanOrEqual(OBJECTS_PER_STEP);
    expect(copied.perAlarm.filter((count) => count > 0)).toHaveLength(Math.ceil(expected.length / OBJECTS_PER_STEP));
    const calls = await creates(flows);
    expect(calls.map((call) => call.key)).toEqual(expected);
    expect(new Set(calls.map((call) => JSON.stringify(call.props)))).toEqual(
      new Set([JSON.stringify(HOME_COPY_PROPS)]),
    );
    for (const key of expected) {
      const stored = new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0));
      expect(
        new Uint8Array(await (await flows.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()),
        key,
      ).toEqual(stored);
    }
    // The backup as it is: not latest.json, and no part of the one-time tokens a backup leaves out.
    expect((await fake(flows)).objects.map((object) => object.key).sort()).toEqual([...expected].sort());
    expect(manifest.excluded.tables).toContain('ops_tokens');
    expect(manifest.tables.map((table) => table.name)).not.toContain('ops_tokens');

    // The owner API answers the copy: GetBackupStatus with the backup it holds, GetBackupOverview the same for Home and
    // each app as its status (the stubs report no copy) says.
    const status = await read<BackupStatus>(flows, PATHS.backupStatus, BackupStatusSchema);
    expect(status.second_copy).toMatchObject({ state: 'succeeded', backup_time: status.last_backup_time });
    expect(status.second_copy?.error_code).toBeUndefined();
    expect(status.second_copy?.stale).toBeUndefined();
    expect(status.verification, 'absent before the first verification').toBeUndefined();
    const overview = await read<BackupOverview>(flows, PATHS.backupOverview, BackupOverviewSchema);
    // Home's own: its status without the restore (there was none).
    expect(overview.apps.find((app) => app.entry === 'home')).toEqual({
      entry: 'home',
      status_at: null,
      backup: status,
    });
    const mailHero = overview.apps.find((app) => app.entry === 'mail-hero');
    expect(mailHero).toMatchObject({ status_at: new Date(T).toISOString() });
    expect(mailHero?.backup?.second_copy).toBeUndefined();
    // GetJobOverview has the run that made it, in Home's own record of the job.
    const { jobs } = await read<JobOverview>(flows, PATHS.jobOverview, JobOverviewSchema);
    expect(jobs.find((job) => job.id === 'home-backup')?.job?.recent_runs?.[0]).toMatchObject({ state: 'succeeded' });

    // The next day's backup is copied in turn; the first is never created again.
    await alarms(flows, home, Math.max(at, NEXT_SLOT), async () => (await newest(bucket)).prefix !== prefix);
    const second = await newest(bucket);
    await alarms(flows, home, NEXT_SLOT + 30_000, async () =>
      (await fake(flows)).objects.some((object) => object.key === `${second.prefix}${MANIFEST}`),
    );
    const keys = (await creates(flows)).map((call) => call.key);
    expect(keys.slice(expected.length)).toEqual([...second.parts, `${second.prefix}${MANIFEST}`]);
    expect(new Set(keys).size).toBe(keys.length);
    // A tick after that raises none of the second copy's conditions.
    await flows.tick(NEXT_SLOT + 30 * MIN);
    expect((await digest(home)).filter((key) => key.includes('second_copy'))).toEqual([]);
  });

  it('copies nothing while a restore is unfinished, then goes on', async () => {
    const { flows, home, bucket } = await start();
    const at = (await alarms(flows, home, T + 1000, async () => (await bucket.get('latest.json')) !== null)).at;
    await home.probeKv('restore', { phase: 'failed' });
    const { calls } = await fake(flows);
    for (let step = 0; step < 5; step++) await home.probeAlarm(at + step * 1000);
    expect((await fake(flows)).calls).toEqual(calls);
    expect(await creates(flows)).toEqual([]);
    await home.probeKv('restore', null);
    const { prefix } = await newest(bucket);
    await alarms(flows, home, at + 5000, async () =>
      (await fake(flows)).objects.some((object) => object.key === `${prefix}${MANIFEST}`),
    );
    expect((await creates(flows)).at(-1)?.key).toBe(`${prefix}${MANIFEST}`);
  });
});

it('an empty Home whose Storage has no Dropbox yet writes nothing for a week, then starts without its backup', async () => {
  const { flows, home } = await open();
  // What the first hour of asking left (@ziyixi/backup-copy PullState, @ziyixi/backup-kit findings.ts), `days` ago.
  const asked = async (days: number) => {
    const now = T;
    const counts = {
      errors: 0,
      cursor: '',
      pages: 0,
      prefix: null,
      offset: 0,
      created: 0,
      existing: 0,
      bytes: 0,
      jobs: 0,
    };
    const times = { started_at: now - days * 86_400_000, next_at: now + 3_600_000, ended_at: now };
    await home.probeKv('second_copy_pull', { phase: 'listing', outcome: 'storage_not_connected', ...counts, ...times });
    await home.probeKv('restore_checked', { done: false, open: true });
  };
  const rows = async () => (await home.probeSelect('SELECT key FROM state')).length;
  await asked(6);
  await flows.tick(T);
  expect(await rows()).toBe(0);
  const refused = await flows.fetch(PATHS.jobOverview);
  expect(refused.status).toBe(400);
  expect(await refused.text()).toContain('RESTORE_RUNNING');
  await asked(8);
  await flows.tick(T);
  expect(await rows()).toBeGreaterThan(0);
});
