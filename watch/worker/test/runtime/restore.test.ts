/**
 * docs/backup.md rehearsed with the real WatchState in workerd: a store with watches, changes, notifications, a task
 * request Tasks never created and page evidence (texts and a screenshot) backs itself up from its alarm at the daily
 * slot (owner writes refused meanwhile, Home's view after); tools/backup-restore.ts downloads the backup with wrangler,
 * checks it and uploads it into the bucket of a new namespace; the owner names it there through the API (the private
 * binding may not, other writes wait); the new store then equals the old one row for row, its empty evidence bucket
 * holds every object byte for byte, and nothing old acts again: no task, no Work report (the event feed's positions
 * expire). A new object whose bucket names a newest backup restores it by itself before it looks at a page. An object the
 * Worker no longer addresses stops its alarm. The monthly restore drill restores the newest backup
 * into the scratch object with this same restore and the store keeps its end. Synthetic pages only.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BackupRestore_State, BackupStatus_State } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { Watch_Fetcher, Watch_NotifyPolicy } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { EXCLUDED_TABLES } from '../../src/backup.ts';
import { RESTORE_SEQUENCE_GAP } from '../../src/restore.ts';
import { loadBucket, saveBucket, wranglerThroughFiles } from '../../../../tools/worker-test/wrangler-files.mts';
import { page } from '../fake-sites.ts';
import {
  DAY,
  dump,
  HOUR,
  MINUTE,
  op,
  privateClient,
  reasonOf,
  rejection,
  startHarness,
  T0,
  type Harness,
} from './harness.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, '../../../tools/backup-restore.ts');
const WRANGLER = process.env.BAZEL_WRANGLER
  ? resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.BAZEL_WRANGLER)
  : join(HERE, '../../node_modules/.bin/wrangler');
const BUCKET = 'watch-backups';
/** 2026-10-02T11:23:00Z: the daily slot after a day of checks. */
const SLOT = T0 + DAY + 11 * HOUR + 23 * MINUTE;
const SHOP = 'https://shop.example.com/kettle';
const ALERT = 'https://tickets.example.com/concert';
const SPA = 'https://spa.example.com/app';

let a: Harness;
let b: Harness | undefined;
let work: string;

beforeAll(async () => {
  a = await startHarness({ evidence: true, backups: true, browser: true, tasks: true });
  work = await mkdtemp(join(tmpdir(), 'watch-restore-'));
});

afterAll(async () => {
  await a.dispose();
  await b?.dispose();
  await rm(work, { recursive: true, force: true });
});

const shop = (n: number) =>
  page(
    'Synthetic kettle',
    `<p>The synthetic kettle costs ${String(100 - n)} coins today.</p><p>Stable footer line.</p>`,
  );
const alert = (n: number) =>
  page('Synthetic tickets', `<p>Synthetic concert seats left: ${String(40 - n)} in the hall.</p>`);
const spa = page('Synthetic app', '<p>Rendered by JavaScript: 42 synthetic items in stock.</p>');

interface Manifest {
  tables: { name: string; rows: number }[];
  evidence: { objects: { key: string }[] };
}

async function backupJobOpen(h: Harness): Promise<boolean> {
  return ((await h.kv('backup')) as { job: unknown } | null)?.job != null;
}

/** The owner's tool; the bucket's parts go through files beside the real wrangler (tools/worker-test/wrangler-files.mts). */
const tool = (...args: string[]) =>
  spawnSync(
    process.execPath,
    [
      TOOL,
      ...args,
      ...(args[0] === 'verify'
        ? []
        : ['--wrangler', wranglerThroughFiles(join(work, `${args[0] ?? ''}-files`), WRANGLER)]),
    ],
    { encoding: 'utf8' },
  );

/**
 * A day of a store: three watches (one rendered with a screenshot), changes, a digest, an urgent task, one more of each
 * waiting, and a task request Tasks never created; then the daily slot backs it up. Answers the open task request, the
 * watch feed's position and the store's rows.
 */
async function backUpADayOfStore() {
  a.sites.html(SHOP, shop(0));
  a.sites.html(ALERT, alert(0));
  a.browser.pages.set(SPA, spa);
  await a.clock(T0 + HOUR);
  await a.api.createWatch({
    watchId: 'shop',
    requestId: op(),
    watch: { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60, stability: { skipConfirmation: true } },
  });
  await a.api.createWatch({
    watchId: 'alert',
    requestId: op(),
    watch: {
      displayName: '合成：门票',
      uri: ALERT,
      checkIntervalMinutes: 60,
      notifyPolicy: Watch_NotifyPolicy.URGENT,
      stability: { skipConfirmation: true },
    },
  });
  await a.api.createWatch({
    watchId: 'spa',
    requestId: op(),
    watch: { displayName: '合成：应用', uri: SPA, fetcher: Watch_Fetcher.BROWSER },
  });
  // The first alarm after the release backs the store up at once (it has no backup state), then checks.
  await a.run(T0 + HOUR);
  expect((await a.backup.getBackupStatus({ name: 'backupStatus' })).lastBackup).toBe('backups/2026-10-01T010000Z/');
  a.sites.html(SHOP, shop(1));
  a.sites.html(ALERT, alert(1));
  await a.clock(T0 + 3 * HOUR);
  await a.run(T0 + 3 * HOUR);
  await a.clock(T0 + 14 * HOUR);
  await a.run(T0 + 14 * HOUR);
  const sent = (await a.tasksState()).tasks.length;
  expect(sent).toBe(2);
  a.sites.html(SHOP, shop(2));
  a.sites.html(ALERT, alert(2));
  await a.tasks({ create: 'throw' });
  await a.clock(T0 + 16 * HOUR);
  await a.run(T0 + 16 * HOUR);
  const [open] = await a.sql<{ intent_id: string }>(`SELECT intent_id FROM intents WHERE state = 'open'`);
  expect(open).toBeDefined();
  expect(await a.sql(`SELECT count(*) AS n FROM notifications WHERE delivered_at IS NULL`)).toEqual([{ n: 1 }]);
  const cursor = (await privateClient(a).pollWatchEvents({ baseline: true, cursor: '', pageSize: 100 })).cursor;
  expect(await a.sql(`SELECT count(*) AS n FROM evidence_snapshots WHERE image_key != ''`)).not.toEqual([{ n: 0 }]);

  // The daily slot: the job copies the store in steps; meanwhile owner writes wait, reads go on.
  await a.clock(SLOT);
  expect((await a.step(SLOT)) as unknown).toMatchObject({ job: 'backup' });
  expect(
    reasonOf(
      await rejection(
        a.api.createWatch({ watchId: 'late', requestId: op(), watch: { displayName: 'late', uri: SHOP } }),
      ),
    ),
  ).toBe('BACKUP_RUNNING');
  expect(reasonOf(await rejection(a.api.pauseWatch({ name: 'watches/shop', requestId: op() })))).toBe('BACKUP_RUNNING');
  expect((await a.api.getWatch({ name: 'watches/shop' })).displayName).toBe('合成：水壶');
  let at = SLOT;
  for (let steps = 0; (await backupJobOpen(a)) && steps < 50; steps++) at = (await a.step(at + 1000)).next;
  expect(await backupJobOpen(a)).toBe(false);
  const status = await a.api.getServiceStatus({ name: 'serviceStatus' });
  // The health view embeds the backup's status as BackupService answers it.
  expect(status.backup?.lastBackup).toBe('backups/2026-10-02T112300Z/');
  expect(status.backup?.state).toBe(BackupStatus_State.SUCCEEDED);
  expect(status.backup).toEqual(await a.backup.getBackupStatus({ name: 'backupStatus' }));
  const ops = (await a.opsStatus()) as {
    counters: Record<string, number>;
    last_backup_at: string | null;
    signals: { code: string }[];
  };
  expect(ops.last_backup_at).toMatch(/^2026-10-02T11:23:0\dZ$/);
  expect(ops.counters.backup_age_seconds).toBeGreaterThanOrEqual(0);
  expect(ops.signals.map((signal) => signal.code)).not.toContain('backup_failed');
  // A store with a watch is never restored into.
  expect(reasonOf(await rejection(a.backup.restoreBackup({ name: 'backupStatus', backup: '' })))).toBe(
    'STORE_NOT_EMPTY',
  );
  const source = await dump(a);
  return { open, cursor, source };
}

/** The owner's machine restores the newest backup into a new namespace, whose next alarm backs it up again. */
async function restoreIntoNewNamespace() {
  // The owner's machine: download the newest backup, check it, upload it into a new namespace's bucket.
  await saveBucket(await a.mf.getR2Bucket('BACKUPS'), join(work, 'download-files'), BUCKET);
  const downloaded = tool('download', '--out', join(work, 'restore'), '--local', '--persist-to', a.persistTo);
  expect(downloaded.status, downloaded.stderr).toBe(0);
  expect(downloaded.stdout).toContain('backup backups/2026-10-02T112300Z/\n');
  expect(downloaded.stdout).toMatch(/\nPASS watches rows=3 parts=1\n/);
  expect(downloaded.stdout.trim().split('\n').at(-1)).toBe('download PASS');
  const verified = tool('verify', '--in', join(work, 'restore'));
  expect(verified.status, verified.stderr).toBe(0);
  const target = join(work, 'new-namespace');
  const uploaded = tool('upload', '--in', join(work, 'restore'), '--bucket', BUCKET, '--local', '--persist-to', target);
  expect(uploaded.status, uploaded.stderr).toBe(0);
  const restoreTarget = await startHarness({
    evidence: true,
    backups: true,
    browser: true,
    tasks: true,
    persistTo: target,
    unsettled: true,
  });
  b = restoreTarget;
  await loadBucket(await b.mf.getR2Bucket('BACKUPS'), join(work, 'upload-files'), BUCKET);
  b.sites.html(SHOP, shop(2));
  b.sites.html(ALERT, alert(2));
  b.browser.pages.set(SPA, spa);

  // A new object: an empty store is never backed up (the good backups stay), and it may be restored.
  const restoredAt = SLOT + 2 * HOUR;
  await b.clock(restoredAt);
  await b.run(restoredAt);
  expect(await b.mf.getR2Bucket('BACKUPS').then((bucket) => bucket.get('latest.json'))).toBeNull();
  // An upload writes no latest.json, so the store looked for the newest backup and found none: the owner names it.
  expect(reasonOf(await rejection(b.backup.restoreBackup({ name: 'backupStatus', backup: '' })))).toBe(
    'BACKUP_NOT_FOUND',
  );
  const forbidden = await b.serviceFetch(
    '/api/v1/backupStatus:restoreBackup',
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' },
    'read-write',
  );
  expect(forbidden.status).toBe(403);
  const started = await b.backup.restoreBackup({ name: 'backupStatus', backup: 'backups/2026-10-02T112300Z/' });
  expect(started.restore?.state).toBe(BackupRestore_State.RUNNING);
  expect(started.restore?.backup).toBe('backups/2026-10-02T112300Z/');
  // Repeating it while it runs answers its progress; another backup or a write is refused.
  expect((await b.backup.restoreBackup({ name: 'backupStatus', backup: '' })).restore?.state).toBe(
    BackupRestore_State.RUNNING,
  );
  expect(
    reasonOf(
      await rejection(
        b.api.createWatch({ watchId: 'early', requestId: op(), watch: { displayName: 'early', uri: SHOP } }),
      ),
    ),
  ).toBe('RESTORE_RUNNING');
  // Home's guard waits too (the restore counts the meta rows against the manifest).
  await expect(
    b.opsSetGuard({ level: 'shed', reason: 'do_rows_read_high', until: new Date(restoredAt + HOUR).toISOString() }),
  ).rejects.toThrow('unavailable');
  // Neither does an operation run: the ledger may be partly loaded.
  const run = {
    run_id: 'op-2026-10-02-0000dead',
    op: 'backup_now',
    target: null,
    until: null,
    reason: 'x',
    via: 'agent',
  };
  await expect(b.opsRunOp(run)).rejects.toThrow('unavailable');
  await expect(b.opsGetOpRun(run.run_id)).rejects.toThrow('unavailable');
  // Its steps, and not one more: the next alarm would check the watches.
  let at = restoredAt;
  for (let steps = 0; steps < 50; steps++) {
    at = (await b.step(at)).next;
    if ((await b.backup.getBackupStatus({ name: 'backupStatus' })).restore?.state !== BackupRestore_State.RUNNING)
      break;
  }
  const done = (await b.backup.getBackupStatus({ name: 'backupStatus' })).restore;
  expect(done?.state).toBe(BackupRestore_State.SUCCEEDED);
  const manifest = (await (
    await b.mf.getR2Bucket('BACKUPS')
  )
    .get('backups/2026-10-02T112300Z/manifest.json')
    .then((object) => object?.json())) as Manifest;
  // Every table is in the backup but those left out on purpose and the kit's record of the copied files.
  const all = await a.sql<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*' ORDER BY name`,
  );
  expect(manifest.tables.map((table) => table.name)).toEqual(
    all.map((table) => table.name).filter((name) => ![...EXCLUDED_TABLES, 'backup_evidence'].includes(name)),
  );
  expect(done?.tables.map((table) => [table.table, table.restoredRowCount, table.expectedRowCount])).toEqual(
    manifest.tables.map((table) => [table.name, table.rows, table.rows]),
  );
  expect(
    manifest.evidence.objects.filter((object) => object.key.startsWith('captures/')).length,
  ).toBeGreaterThanOrEqual(5);
  expect(manifest.evidence.objects.filter((object) => object.key.startsWith('images/')).length).toBe(1);
  expect(done?.objects?.restoredCount).toBe(manifest.evidence.objects.length);
  expect(done?.objects?.missingCount).toBe(0);
  // The next alarm backs the restored store up: Home sees a fresh age.
  expect((await b.step(at)) as unknown).toMatchObject({ job: 'backup' });
  for (let steps = 0; (await backupJobOpen(b)) && steps < 50; steps++) at = (await b.step(at + 1000)).next;
  expect((await b.backup.getBackupStatus({ name: 'backupStatus' })).lastBackup).toMatch(
    /^backups\/2026-10-02T1323\d\dZ\/$/,
  );
  return { copy: restoreTarget, manifest, restoredAt };
}

const LONG = { timeout: 300_000 };

describe('backup and restore of the real WatchState', () => {
  // The whole rehearsal starts a process for each of the owner's commands: past two minutes on a busy runner.
  it('backs up at the daily slot, restores into a new namespace, and nothing old acts again', LONG, async () => {
    const { open, cursor, source } = await backUpADayOfStore();
    const { copy, manifest, restoredAt } = await restoreIntoNewNamespace();

    // Row for row, but for what keeps the old state from acting again.
    const restored = await dump(copy);
    expect(Object.keys(restored)).toEqual(Object.keys(source));
    for (const name of Object.keys(source))
      if (!['notifications', 'intents', 'sqlite_sequence', 'meta'].includes(name))
        expect(restored[name], name).toEqual(source[name]);
    const events = `SELECT id, kind, watch_id, change_id, policy, created_at, evidence_only, before_evidence, after_evidence FROM notifications ORDER BY id`;
    expect(await copy.sql(events)).toEqual(await a.sql(events));
    expect(await copy.sql(`SELECT count(*) AS n FROM notifications WHERE delivered_at IS NULL`)).toEqual([{ n: 0 }]);
    expect(await copy.sql(`SELECT state, last_code FROM intents WHERE intent_id = ?`, open?.intent_id ?? '')).toEqual([
      { state: 'superseded', last_code: 'restored' },
    ]);
    const floor = (rows: string[] | undefined) =>
      (rows ?? []).filter((row) => !row.includes(`"key":"'watch_events_floor'"`));
    expect(floor(restored.meta)).toEqual(floor(source.meta));
    const [head] = await a.sql<{ seq: number }>(`SELECT seq FROM sqlite_sequence WHERE name = 'notifications'`);
    expect(await copy.sql(`SELECT seq FROM sqlite_sequence WHERE name = 'notifications'`)).toEqual([
      { seq: (head?.seq ?? 0) + RESTORE_SEQUENCE_GAP },
    ]);

    // The evidence: an empty bucket now holds every object the snapshots name, byte for byte.
    const oldEvidence = await a.mf.getR2Bucket('EVIDENCE_STORE');
    const newEvidence = await copy.mf.getR2Bucket('EVIDENCE_STORE');
    expect((await newEvidence.list()).objects.map((object) => object.key).sort()).toEqual(
      manifest.evidence.objects.map((object) => object.key).sort(),
    );
    const bytes = async (bucket: typeof oldEvidence, key: string) =>
      Array.from(
        new Uint8Array(await ((await bucket.get(key)) as { arrayBuffer(): Promise<ArrayBuffer> }).arrayBuffer()),
      );
    for (const object of manifest.evidence.objects)
      expect(await bytes(newEvidence, object.key), object.key).toEqual(await bytes(oldEvidence, object.key));
    const shown = await copy.api.getWatch({ name: 'watches/spa' });
    const image = await copy.api.getSnapshotImage({ name: `${shown.latestSnapshot}/image` });
    expect(image.available).toBe(true);

    // Nothing old acts again: a day of checks and the digest send no task, and a saved feed position expires.
    expect(
      reasonOf(await rejection(privateClient(copy).pollWatchEvents({ cursor, baseline: false, pageSize: 100 }))),
    ).toBe('CURSOR_EXPIRED');
    const fresh = await privateClient(copy).pollWatchEvents({ baseline: true, cursor: '', pageSize: 100 });
    expect(
      (await privateClient(copy).pollWatchEvents({ cursor: fresh.cursor, baseline: false, pageSize: 100 })).events,
    ).toEqual([]);
    for (let day = restoredAt; day <= restoredAt + DAY; day += 2 * HOUR) {
      await copy.clock(day);
      await copy.run(day);
    }
    expect(await copy.tasksState()).toMatchObject({ calls: [], tasks: [] });
    expect((await copy.api.getWatch({ name: 'watches/shop' })).health?.lastFailure).toBe(0);
    // Writes are open again.
    await copy.api.pauseWatch({ name: 'watches/shop', requestId: op() });
  });

  it('an object the Worker no longer addresses keeps its data and stops its alarm', async () => {
    const h = await startHarness({ bindings: { DEV_MANUAL_ALARMS: 'false' } });
    try {
      // An API call arms an alarm on any object; the retired one's fires once and is never armed again.
      expect((await h.named('watch-v0', true)).alarm).not.toBeNull();
      const started = Date.now();
      while ((await h.named('watch-v0', false)).alarm !== null) {
        expect(Date.now() - started).toBeLessThan(15_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(h.logs).toContain('{"event":"retired"}');
      // The Worker's own object goes on: its alarm is armed again after it runs.
      await h.api.getServiceStatus({ name: 'serviceStatus' });
      const first = await h.alarmAt();
      expect(first).not.toBeNull();
      const until = Date.now();
      while ((await h.alarmAt()) === first) {
        expect(Date.now() - until).toBeLessThan(15_000);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await h.alarmAt()).not.toBeNull();
    } finally {
      await h.dispose();
    }
  });
});

describe('a new object whose bucket holds a backup', () => {
  it('restores the newest one by itself, and asks no site and takes no write before that', async () => {
    const old = await startHarness({ evidence: true, backups: true });
    const h = await startHarness({ evidence: true, backups: true, unsettled: true });
    try {
      old.sites.html(SHOP, shop(0));
      await old.clock(T0 + HOUR);
      const watch = { displayName: '合成：水壶', uri: SHOP, checkIntervalMinutes: 60 };
      await old.api.createWatch({ watchId: 'shop', requestId: op(), watch });
      await old.run(T0 + HOUR);
      const from = await old.mf.getR2Bucket('BACKUPS');
      const to = await h.mf.getR2Bucket('BACKUPS');
      for (const { key } of (await from.list()).objects)
        await to.put(key, new Uint8Array((await (await from.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0)));

      const at = T0 + 2 * HOUR;
      await h.clock(at);
      const early = h.api.createWatch({ watchId: 'early', requestId: op(), watch });
      expect(reasonOf(await rejection(early))).toBe('RESTORE_RUNNING');
      expect((await h.step(at)).job).toBe('restore');
      expect(await h.opsStatus()).toMatchObject({ health: 'down', modes: { maintenance: true } });
      let last = await h.step(at + 1000);
      for (let steps = 2; last.job === 'restore' && steps < 50; steps++) last = await h.step(at + steps * 1000);
      expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).restore).toMatchObject({
        state: BackupRestore_State.SUCCEEDED,
        backup: 'backups/2026-10-01T010000Z/',
      });
      expect(await h.opsStatus()).toMatchObject({ modes: { maintenance: false } });
      expect((await h.api.listWatches({})).watches.map(({ name }) => name)).toEqual(['watches/shop']);
      expect(h.sites.requests).toEqual([]);
    } finally {
      await old.dispose();
      await h.dispose();
    }
  });
});

describe('the monthly restore drill', () => {
  it("restores the newest backup with Watch's own restore into the scratch object, and the store keeps the drill's end", async () => {
    const h = await startHarness({ backups: true });
    try {
      h.sites.html(SHOP, shop(0));
      await h.clock(T0 + HOUR);
      await h.api.createWatch({
        watchId: 'shop',
        requestId: op(),
        watch: {
          displayName: '合成：水壶',
          uri: SHOP,
          checkIntervalMinutes: 60,
          stability: { skipConfirmation: true },
        },
      });
      // The first alarm backs the store up at once; the drill's first call comes only after that backup completed.
      let at = T0 + HOUR;
      let drillAt: number | undefined;
      for (let steps = 0; steps < 50 && drillAt === undefined; steps++) {
        await h.clock(at);
        await h.drillClock(at);
        const result = await h.step(at);
        if (result.job === 'restore_drill') drillAt = at;
        else at = Math.max(at + 1000, result.next);
      }
      if (drillAt === undefined) throw new Error('no drill call');
      expect((await h.backup.getBackupStatus({ name: 'backupStatus' })).lastBackup).toBe('backups/2026-10-01T010000Z/');
      expect(await h.drillState()).toMatchObject({
        backup: 'backups/2026-10-01T010000Z/',
        phase: 'running',
        drill: true,
      });
      // Nothing to report before the drill's end.
      const before = (await h.opsStatus()) as { counters: Record<string, number>; signals: { code: string }[] };
      expect(before.counters.restore_drill_age_hours).toBeUndefined();
      expect(before.signals.map((signal) => signal.code).filter((code) => code.startsWith('restore_drill'))).toEqual(
        [],
      );

      // The scratch runs the restore's steps in its own alarm, then arms nothing.
      let scratchAt = drillAt;
      for (let steps = 0; steps < 50 && ((await h.drillState()) as { phase: string }).phase === 'running'; steps++) {
        await h.drillClock(scratchAt);
        const { next, job } = await h.drillStep(scratchAt);
        expect(job).toBe('restore_drill');
        scratchAt = Math.max(scratchAt + 1000, next ?? scratchAt);
      }
      const state = (await h.drillState()) as {
        phase: string;
        drill: boolean;
        error_code: string;
        verification: { name: string; ok: boolean }[];
      };
      expect(state).toMatchObject({
        backup: 'backups/2026-10-01T010000Z/',
        phase: 'done',
        drill: true,
        error_code: '',
      });
      expect(state.verification.map((check) => check.name)).toContain('watches');
      expect(state.verification.every((check) => check.ok)).toBe(true);
      expect((await h.drillStep(scratchAt + 1000)).next).toBeNull();

      // The store reads the scratch back DRILL_POLL_MS later and keeps a passed drill; Ops reports its age.
      const read = drillAt + 5 * MINUTE;
      await h.clock(read);
      expect(await h.step(read)).toMatchObject({ job: 'restore_drill' });
      const after = (await h.opsStatus()) as { counters: Record<string, number>; signals: { code: string }[] };
      expect(after.counters.restore_drill_age_hours).toBe(0);
      expect(after.signals.map((signal) => signal.code).filter((code) => code.startsWith('restore_drill'))).toEqual([]);
      // The next drill is a month away: the store's next step is a scheduler pass again, its data untouched.
      await h.clock(read + 1000);
      expect((await h.step(read + 1000)).job).toBeUndefined();
      expect((await h.api.getWatch({ name: 'watches/shop' })).displayName).toBe('合成：水壶');
    } finally {
      await h.dispose();
    }
  });
});
