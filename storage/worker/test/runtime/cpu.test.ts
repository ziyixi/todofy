/**
 * CPU inside workerd of what this release adds to StorageState, measured and calibrated by the shared meter
 * (tools/workerd-cpu/workerd-cpu.mts): a sampled CPU profile of the Worker's isolate around each call, and the machine's
 * speed from a fixed workload run in the same isolate. The bounds are milliseconds of the reference machine.
 *
 * The Alarm's jobs run on a store as large as Storage keeps: 34,560 `usage_daily` rows, as many as 90 days of counters
 * for 64 keys and six operations hold. A restore of its backup, the restored store's own backup and a manifest cleanup
 * of 60 entries into the trash, each with every step, stay far below one Durable Object invocation's 30 s; an
 * application write into a tier-B namespace (the quota check and its total), a replacement (the replaced revision read
 * first) and the Ops status take a few milliseconds. The session runs in COLD_ISOLATES fresh isolates
 * (measureInIsolates), the cleanup in the last one only, and the bounds hold each number's median across them. Synthetic
 * data and a fake Dropbox only.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBelow,
  COLD_ISOLATES,
  connectCpuMeter,
  CPU_TEST_TIMEOUT_MS,
  measureInIsolates,
  type CpuMeter,
  type Isolate,
  type Measurement,
} from '../../../../tools/workerd-cpu/workerd-cpu.mts';
import { MemoryBucket, backupJob, closeStores, seed, stateStore } from '../backup-fixture.ts';
import { HASH, harness } from './harness.ts';

/** A Durable Object invocation's CPU limit, which an Alarm step has. */
const ALARM_CPU_MS = 30_000;
/**
 * Every step of a restore, or of a backup, of the largest store together: a tenth of one invocation's limit. Measured
 * (2026-11-28, three isolates): a restore 220-270 ms, the backup 70-100 ms, a cleanup 110-120 ms, in reference
 * milliseconds.
 */
const ALARM_JOB_BOUND_MS = 0.1 * ALARM_CPU_MS;
/**
 * A request: GitHub's runners read first runs up to 8.3 ms (status, the isolate's first call) and warm medians up to
 * 2.2 ms in the CI runs of 2026-12-23 and 24; the first-run bound is twice that (tools/workerd-cpu/README.md).
 */
const REQUEST_COLD_BOUND_MS = 16;
const REQUEST_BOUND_MS = 5;
const RUNS = 9;
const USAGE_ROWS = 90 * 64 * 6;
const SLOT = Date.parse('2026-11-28T06:13:00Z');
const RESTORE = 'Alarm: a restore of the largest store, every step';
const CLEANUP = 'Alarm: a manifest cleanup of 60 entries, every step until the trash';
const BACKUP = "Alarm: the restored store's backup, every step";

let backup = new MemoryBucket();
beforeAll(async () => {
  const source = stateStore();
  // 90 UTC days ending today (64 credentials × 6 operations), so flushUsage() keeps all 34,560 rows live.
  seed(source, USAGE_ROWS, { at: Date.now(), clients: 64 });
  backup = new MemoryBucket();
  await backupJob(source, backup, SLOT);
});
afterAll(closeStores);

type Harness = Awaited<ReturnType<typeof harness>>;
interface StorageIsolate extends Isolate {
  readonly h: Harness;
  /** Starts a fresh workerd isolate on the same persisted SQLite store and reconnects the CPU meter. */
  restart(): Promise<void>;
}

async function startIsolate(): Promise<StorageIsolate> {
  // Mail Hero's copy under rolling retention: its app starts the cleanup the last measure runs (BackupObjects retire).
  const h = await harness(true, {
    callers: '{"home":"home-copies","mail-hero":"mail-hero-copies"}',
    retention: '["mail-hero-copies"]',
  });
  try {
    const bucket = await h.backups();
    for (const [key, object] of backup.objects)
      await bucket.put(key, object.data, { customMetadata: object.customMetadata });
    let activeMeter: CpuMeter = await connectCpuMeter(h.runtime, 'storage');
    return {
      h,
      get meter() {
        return activeMeter;
      },
      async restart() {
        activeMeter.close();
        await h.restart();
        activeMeter = await connectCpuMeter(h.runtime, 'storage');
      },
      async dispose() {
        activeMeter.close();
        await h.dispose();
      },
    };
  } catch (error) {
    await h.dispose();
    throw error;
  }
}

/** Polls the backup status until `ready`; each poll is one small owner read. */
async function until(
  h: Harness,
  ready: (status: { state?: string; restore?: { state?: string } }) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 600; attempt++) {
    if (ready(await (await h.owner('backupStatus')).json())) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('the Alarm did not get there');
}

async function session(isolate: StorageIsolate, index: number): Promise<Measurement[]> {
  const { h } = isolate;
  const restore = await isolate.meter.measure(
    RESTORE,
    async () => {
      if ((await h.owner('backupStatus:restoreBackup', 'POST', { backup: '' })).status !== 200)
        throw new Error('restore refused');
      await until(h, (status) => status.restore?.state === 'succeeded');
    },
    1,
  );
  const backed = await isolate.meter.measure(BACKUP, () => until(h, (status) => status.state === 'succeeded'), 1);
  // Measure request-path cold runs in a fresh isolate over the full 34,572-row store, without inheriting the
  // preceding restore/backup Alarm jobs' uncollected heap garbage (which otherwise bills major GC to Ops status()).
  await isolate.restart();
  await h.connect();
  const key = (await h.client('home')).api_key;
  let creates = 0;
  const create = await isolate.meter.measure(
    'PUT create into a tier-B namespace',
    async () => {
      const response = await h.machine('content?key=create-' + String(creates++), key, {
        method: 'PUT',
        body: new Uint8Array(64),
        headers: { 'content-length': '64', 'if-none-match': '*' },
      });
      if (response.status !== 200) throw new Error('create failed');
      await response.text();
    },
    RUNS,
  );
  const head = await h.machine('content?key=head.json', key, {
    method: 'PUT',
    body: new Uint8Array(32),
    headers: { 'content-length': '32', 'if-none-match': '*' },
  });
  let revision = (await head.json<{ revision: string }>()).revision;
  const replace = await isolate.meter.measure(
    'PUT replace (the replaced revision read first)',
    async () => {
      const response = await h.machine('content?key=head.json', key, {
        method: 'PUT',
        body: new Uint8Array(48),
        headers: { 'content-length': '48', 'if-match': revision },
      });
      if (response.status !== 200) throw new Error('replace failed');
      revision = (await response.json<{ revision: string }>()).revision;
    },
    RUNS,
  );
  const status = await isolate.meter.measure(
    'Ops status()',
    async () => {
      if (!('ok' in (await h.ops('status')))) throw new Error('status failed');
    },
    RUNS,
  );
  // One run of the cleanup, far below its bound, is enough: an isolate per run would mostly wait for its Alarm.
  if (index < COLD_ISOLATES - 1) return [restore, backed, create, replace, status];
  // A cleanup of 60 entries: 60 parts and their manifest, published by the app that retires its own copy.
  const created = async (key: string, bytes: Uint8Array) => {
    const answer = await h.backupObjects('retiring', 'create', [key, bytes.byteLength, HASH(bytes)], bytes);
    if (!('ok' in answer)) throw new Error('create refused');
    return answer.ok as { key: string; revision: string; size_bytes: number; content_hash: string };
  };
  const root = await created('snapshots/new/manifest.json', new TextEncoder().encode('{"kept":true}'));
  const entries = [];
  for (let pack = 0; pack < 60; pack++)
    entries.push(
      await created('snapshots/old/' + String(pack), new TextEncoder().encode('synthetic part ' + String(pack))),
    );
  const manifest = JSON.stringify({
    format: 'storage-cleanup-v1',
    manifest_id: 'retention-20261128t000000z',
    namespace: 'mail-hero-copies',
    created_at: '2026-11-28T00:00:00Z',
    roots: [{ namespace: 'mail-hero-copies', key: root.key, revision: root.revision }],
    entries,
  });
  await created('.storage-cleanup/retention-20261128t000000z.json', new TextEncoder().encode(manifest));
  const cleanup = await isolate.meter.measure(
    CLEANUP,
    async () => {
      const started = await h.backupObjects('retiring', 'retire', ['retention-20261128t000000z']);
      if (!('ok' in started)) throw new Error('cleanup refused');
      for (let attempt = 0; attempt < 600; attempt++) {
        const overview = await (
          await h.owner('overview')
        ).json<{ cleanup_batches?: { state: string; moved_count?: number }[] }>();
        if (overview.cleanup_batches?.some((batch) => batch.state === 'trashed' && batch.moved_count === 60)) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('the cleanup did not get there');
    },
    1,
  );
  return [restore, backed, create, replace, status, cleanup];
}

describe('CPU of the Alarm jobs and the requests this release adds', () => {
  it(
    'restores and backs up the largest store far inside one invocation, and keeps writes and status below 10 ms',
    { timeout: CPU_TEST_TIMEOUT_MS },
    async () => {
      const { reference } = await measureInIsolates(COLD_ISOLATES, startIsolate, session);
      console.log(
        `cpu bounds (reference ms): an Alarm job < ${ALARM_JOB_BOUND_MS.toFixed(0)}; a request first < ${REQUEST_COLD_BOUND_MS.toFixed(2)}, median < ${REQUEST_BOUND_MS.toFixed(2)}`,
      );
      for (const { label, first, median } of reference.values()) {
        if (label === RESTORE || label === BACKUP || label === CLEANUP) assertBelow(label, first, ALARM_JOB_BOUND_MS);
        else {
          assertBelow(`${label}: first run`, first, REQUEST_COLD_BOUND_MS);
          assertBelow(`${label}: warm median`, median, REQUEST_BOUND_MS);
        }
      }
      expect(reference.size).toBe(6);
    },
  );
});
