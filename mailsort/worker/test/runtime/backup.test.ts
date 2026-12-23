/**
 * What Mailsort's daily backup holds (src/backup.ts) and its restore (src/restore.ts), in workerd with real SQLite Durable
 * Objects and R2; the job itself is @ziyixi/backup-kit's, tested there. A populated MailsortState backs itself up from its
 * alarm; a second, empty Miniflare restores that backup through BackupService (common.backup.v1), and every table matches
 * the first, row for row and value for value (its SQLite type included), with the schema; the pipeline then resumes from
 * the mailbox's current state without a Gmail write. Also: the refusals, a broken part (the failed restore refuses the
 * owner's writes and Ops' runs), the monthly drill in its scratch object, and tools/backup-restore.ts downloading and
 * verifying the same backup with wrangler. All data is synthetic.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { create } from '@ziyixi/proto/protobuf';
import { timestampMs } from '@ziyixi/proto/protobuf/wkt';
import {
  BackupRestore_State as State,
  BackupStatus_State,
  SecondCopy_State,
} from '@ziyixi/proto/common/backup/v1/backup_pb';
import { Mode, SettingsSchema } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { BACKUP_FORMAT } from '../../src/backup.ts';
import { DAY as DAY_MS } from '../../src/limits.ts';
import { MAILSORT_OBJECT } from '../../src/env.ts';
import { SCHEMA_VERSION } from '../../src/store.ts';
import { MAILS, type SyntheticMail } from '../fakes/fixtures.ts';
import { MINUTE, op, reasonOf, rejection, startHarness, T0, type Harness, type StepResult } from './harness.ts';
import { checkGoogleCalls, deliver, modifies, setMode } from './helpers.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const SECOND = 1000;
const TOOL = join(HERE, '../../../tools/backup-restore.ts');
const WRANGLER = process.env.BAZEL_WRANGLER
  ? resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.BAZEL_WRANGLER)
  : join(HERE, '../../node_modules/.bin/wrangler');
/** `r2 object get <bucket>/<key> --file <path> ...`: a copy of `<objects>/<key>` if it is there, else wrangler's. */
const WRANGLER_OR_COPY = `
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [objects, wrangler, ...args] = process.argv.slice(2);
const path = join(objects, args[3].slice(args[3].indexOf('/') + 1));
if (existsSync(path)) copyFileSync(path, args[5]);
else process.exitCode = spawnSync(wrangler, args, { stdio: 'inherit' }).status ?? 1;
`;
/** The first backup's clock: the object has no backup state, so its job starts at once. */
const AT = T0 + 2 * DAY_MS;
const mail = (i: number): SyntheticMail => ({ ...MAILS.bankEn, id: `abc${i.toString(16).padStart(13, '0')}` });

interface BackupManifest {
  format: string;
  started_at: string;
  schema_version: number;
  trigger: string;
  tables: { name: string; rows: number; parts: { key: string }[] }[];
}

/** Every table but SQLite's and Cloudflare's own, sorted by name. */
async function tables(h: Harness): Promise<string[]> {
  const rows = await h.sql<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name`,
  );
  return rows.map((row) => row.name);
}

/** The schema as SQLite keeps it: every table and index statement. */
async function schema(h: Harness): Promise<unknown[]> {
  return h.sql(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY type, name`,
  );
}

/** Every row of every table, each value with its SQLite type (a blob as hex), in primary key order. */
async function dump(h: Harness): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {};
  for (const table of await tables(h)) {
    const columns = await h.sql<{ name: string; pk: number }>(`PRAGMA table_info("${table}")`);
    const key = columns.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
    const values = columns.map(
      ({ name }) => `typeof("${name}"), CASE typeof("${name}") WHEN 'blob' THEN hex("${name}") ELSE "${name}" END`,
    );
    out[table] = await h.sql(
      `SELECT ${values.join(', ')} FROM "${table}" ORDER BY ${key.map((column) => `"${column.name}"`).join(', ')}`,
    );
  }
  return out;
}

/** Alarm ticks a second apart from `now` until the work in progress (a backup job, a restore) ends; the ticks and the last one's result. */
async function settle(
  h: Harness,
  now: number,
  what: 'backup' | 'restore',
  limit = 400,
): Promise<{ ticks: number; last: StepResult }> {
  for (let ticks = 1; ticks <= limit; ticks++) {
    const at = now + (ticks - 1) * SECOND;
    const last = await h.tick(at);
    const state = (await h.kv(what)) as { job?: unknown; phase?: string } | null;
    if (what === 'backup' ? state !== null && state.job === null : state?.phase !== 'running')
      return { ticks, last: { ...last, next: last.next - at } };
  }
  throw new Error(`the ${what} did not end`);
}

async function manifestOf(h: Harness, key?: string): Promise<BackupManifest> {
  const bucket = await h.mf.getR2Bucket('BACKUPS');
  const prefix = key ?? ((await (await bucket.get(LATEST))?.json()) as { key: string }).key;
  return (await (await bucket.get(prefix + MANIFEST))?.json()) as BackupManifest;
}

/** Every object of `from`'s bucket into `to`'s, as an owner would copy a backup into a new account's bucket. */
async function copyBucket(
  from: Harness,
  to: Harness,
  change?: (key: string, data: Uint8Array) => Uint8Array,
): Promise<void> {
  const source = await from.mf.getR2Bucket('BACKUPS');
  const target = await to.mf.getR2Bucket('BACKUPS');
  let cursor: string | undefined;
  do {
    const listed = await source.list({ limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
    for (const object of listed.objects) {
      const data = new Uint8Array((await (await source.get(object.key))?.arrayBuffer()) ?? new ArrayBuffer(0));
      await target.put(object.key, change?.(object.key, data) ?? data);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
}

/** A store with rows in every table: the pipeline's own, and synthetic rows of every historical table. */
async function populate(h: Harness): Promise<void> {
  await h.step(T0);
  await setMode(h, Mode.LIVE);
  await h.api.initializePriorities({ requestId: op() });
  await h.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
  h.up.claude.bucket = 'P2';
  for (let i = 1; i <= 12; i++) deliver(h, mail(i), T0 + MINUTE);
  for (let pass = 2; pass <= 4; pass++) await h.step(T0 + pass * MINUTE);
  expect(modifies(h).length).toBeGreaterThan(0);
  const blob = `X'${Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0')).join('')}'`;
  const statements = [
    `INSERT INTO examples (id, label_id, summary, origin, message_id, embedding, create_time) VALUES ('ex1', 'p2', '合成摘要 "quoted" it''s' || char(10) || 'two lines', 'correction', 'm-ex1', ${blob}, ${String(T0)})`,
    `INSERT INTO examples (id, label_id, summary, origin, message_id, embedding, create_time) VALUES ('ex2', 'p4', '', 'confirmation', NULL, NULL, ${String(T0)})`,
    // Six rows of 1.2 MB: the step's budget spreads them over steps.
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 6)
     INSERT INTO review (id, message_id, kind, state, decider, subject, sender, receive_time, create_time)
     SELECT 'r' || i, 'm-r' || i, 'unsure', 'pending', 'claude', 'Synthetic ' || replace(hex(zeroblob(300000)), '0', 'é'), 'Sender <example.org>', ${String(T0)}, ${String(T0)} FROM n`,
    `INSERT INTO pending (message_id, added_at, not_before, attempts, deferred) VALUES ('abc00000000000ff', ${String(T0)}, ${String(T0 + 30 * DAY_MS)}, 2, ${String(T0)})`,
    `INSERT INTO feedback (key, message_id, change, gmail_label_id, seq) VALUES ('1001:m-f1:added:Label_9', 'm-f1', 'added', 'Label_9', 1001)`,
    `INSERT INTO retired_labels (id, retire_time) VALUES ('old-label', ${String(T0)})`,
    `INSERT INTO gmail_parents (gmail_id, create_time) VALUES ('Label_77', ${String(T0)})`,
    `INSERT INTO trusted_domains (label_id, domain, origin, subdomains, create_time) VALUES ('p2', 'bank.example.com', 'owner', 1, ${String(T0)})`,
    `INSERT INTO replay (job_id, message_id, state, owner_label, outcome, top_p, runner_up_p, combined, create_time) VALUES ('job1', 'm-rp1', 'evaluated', 'p2', 'label', 0.30000000000000004, -1.5e-300, 1e300, ${String(T0)})`,
    `INSERT INTO label_aliases (source_id, target_id) VALUES ('old-p2', 'p2')`,
    `INSERT INTO label_merge_jobs (id, state, phase, plan, create_time, update_time, etag) VALUES ('merge1', 'succeeded', 'done', '{"groups":[]}', ${String(T0)}, ${String(T0)}, 'e1')`,
    `INSERT INTO label_merge_items (job_id, message_id, source_id, target_id, source_gmail_id, target_gmail_id, state) VALUES ('merge1', 'm-mi1', 'old-p2', 'p2', 'Label_1', 'Label_2', 'done')`,
    `INSERT INTO label_merge_hides (job_id, gmail_id, state) VALUES ('merge1', 'Label_1', 'done')`,
    `INSERT INTO unread_batch (message_id, state, ledger_id) VALUES ('m-u1', 'skipped', NULL)`,
    // A guard an older release stored: Ops' normal request clears it, but never while a restore loads it.
    `INSERT INTO meta (key, value) VALUES ('guard_reason', 'usage_80')`,
    `INSERT INTO codex_usage (day, requests, successes, failures, usage_reported, input_tokens, output_tokens) VALUES ('2026-09-30', 3, 2, 1, 1, 9007199254740991, -7)`,
    // Home's operation runs (op-runs.ts): a manual backup that succeeded, and a refusal.
    `INSERT INTO op_runs (run_id, input, op, day, started_at, outcome, code, finished_at, counters) VALUES
       ('op-2026-09-30-0000aaaa', '{"run_id":"op-2026-09-30-0000aaaa"}', 'backup_now', '2026-09-30', ${String(T0 - DAY_MS)}, 'succeeded', NULL, ${String(T0 - DAY_MS + 5000)}, '{"rows":1,"parts":1,"bytes":10}'),
       ('op-2026-09-30-0000bbbb', '{}', 'backup_now', '2026-09-30', ${String(T0 - DAY_MS + 9000)}, 'refused', 'daily_cap', ${String(T0 - DAY_MS + 9000)}, NULL)`,
    // More counters than one part holds: a WITHOUT ROWID table read over several parts in key order.
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 40000)
     INSERT INTO flow (day, stage, outcome, label, n) SELECT printf('2025-%05d', i), 'claude', 'applied', 'p' || (i % 4 + 1), i FROM n`,
  ];
  for (const statement of statements) await h.sql(statement);
}

describe('a populated store backs itself up and restores into an empty one', () => {
  let source: Harness;
  let target: Harness;
  let before: Record<string, unknown[]>;
  let prefix: string;
  /** When the first backup finished: its last step's clock. */
  let finished = 0;
  beforeAll(async () => {
    source = await startHarness({ backups: true });
    await populate(source);
    target = await startHarness({ backups: true, unsettled: true });
  });
  afterAll(async () => {
    checkGoogleCalls(source);
    checkGoogleCalls(target);
    await source.dispose();
    await target.dispose();
  });

  it('covers every table and leaves out the store version; the next job is the next day', async () => {
    const all = await tables(source);
    // Every table holds rows, so the comparison below proves each one.
    before = await dump(source);
    expect(all.filter((table) => before[table]?.length === 0)).toEqual([]);
    const { ticks } = await settle(source, AT, 'backup');
    finished = AT + (ticks - 1) * SECOND;
    expect(ticks).toBeGreaterThan(2);
    prefix = ((await source.kv('backup')) as { last_key: string }).last_key;
    expect(prefix).toBe('backups/2026-10-03T000000Z/');
    const manifest = await manifestOf(source);
    expect(manifest).toMatchObject({
      format: BACKUP_FORMAT,
      started_at: '2026-10-03T00:00:00Z',
      schema_version: SCHEMA_VERSION,
      trigger: 'scheduled',
      excluded: { meta_keys: ['schema_version'] },
    });
    expect(manifest.tables.map((table) => table.name)).toEqual(all);
    for (const table of manifest.tables)
      expect(table.rows, table.name).toBe((before[table.name]?.length ?? 0) - (table.name === 'meta' ? 1 : 0));
    expect(await source.kv('backup')).toMatchObject({ status: 'ok', since: AT, last_backup_at: finished, job: null });
    // The next job is that day's, at 11:41 UTC; until then a tick runs the pipeline.
    expect((await source.tick(AT + MINUTE)).code).not.toBe('backup');
    expect((await source.tick(Date.parse('2026-10-03T11:40:00Z'))).code).not.toBe('backup');
    expect((await source.tick(Date.parse('2026-10-03T11:41:00Z'))).code).toBe('backup');
    await settle(source, Date.parse('2026-10-03T11:41:01Z'), 'backup');
    const next = (await source.kv('backup')) as { last_backup_at: number; last_key: string };
    expect(next.last_key).toBe('backups/2026-10-03T114100Z/');
    finished = next.last_backup_at;
  });

  it('Ops and the backup status report the backup', async () => {
    const status = await source.opsStatus();
    expect(status).toMatchObject({ last_backup_at: new Date(finished).toISOString().replace('.000Z', 'Z') });
    expect((status.counters as Record<string, number>).backup_age_seconds).toBeGreaterThanOrEqual(0);
    expect((status.signals as { code: string }[]).map((signal) => signal.code)).not.toContain('backup_failed');
    const backup = await source.backup.getBackupStatus({ name: 'backupStatus' });
    expect(backup).toMatchObject({
      name: 'backupStatus',
      state: BackupStatus_State.SUCCEEDED,
      lastBackup: 'backups/2026-10-03T114100Z/',
    });
    expect(backup.lastBackupTime && timestampMs(backup.lastBackupTime)).toBe(finished);
    // No restore here, and no BackupObjects binding: nothing is copied.
    expect(backup.restore).toBeUndefined();
    expect(backup.secondCopy?.state).toBe(SecondCopy_State.NOT_CONFIGURED);
  });

  it('refuses a store that holds records, a malformed or missing backup, and a target without the backup', async () => {
    expect(reasonOf(await rejection(source.backup.restoreBackup({ name: 'backupStatus', backup: prefix })))).toBe(
      'STORE_NOT_EMPTY',
    );
    expect(reasonOf(await rejection(target.backup.restoreBackup({ name: 'backupStatus', backup: 'latest' })))).toBe(
      'BAD_REQUEST',
    );
    expect(reasonOf(await rejection(target.backup.restoreBackup({ name: 'backupStatus', backup: prefix })))).toBe(
      'BACKUP_NOT_FOUND',
    );
    // The newest of a bucket that holds none.
    expect(reasonOf(await rejection(target.backup.restoreBackup({ name: 'backupStatus', backup: '' })))).toBe(
      'BACKUP_NOT_FOUND',
    );
    const status = await target.backup.getBackupStatus({ name: 'backupStatus' });
    expect([status.state, status.restore]).toEqual([BackupStatus_State.NEVER, undefined]);
  });

  it('restores into a new object row for row; every other write waits until it succeeded', async () => {
    await copyBucket(source, target);
    const started = await target.backup.restoreBackup({ name: 'backupStatus', backup: prefix });
    expect(started.restore).toMatchObject({ state: State.RUNNING, backup: prefix });
    // Repeating it answers its progress; another backup waits until it ended.
    expect((await target.backup.restoreBackup({ name: 'backupStatus', backup: prefix })).restore).toMatchObject({
      state: State.RUNNING,
      backup: prefix,
    });
    expect(
      reasonOf(
        await rejection(target.backup.restoreBackup({ name: 'backupStatus', backup: 'backups/2026-10-01T000000Z/' })),
      ),
    ).toBe('RESTORE_RUNNING');
    const settings = create(SettingsSchema, { name: 'settings', mode: Mode.OFF });
    expect(
      reasonOf(
        await rejection(target.api.updateSettings({ settings, updateMask: { paths: ['mode'] }, requestId: op() })),
      ),
    ).toBe('RESTORE_RUNNING');
    // Neither a pass nor a backup runs meanwhile, and Ops' normal guard request changes no restored row.
    expect(await target.step(AT)).toMatchObject({ code: 'restoring' });
    expect((await target.tick(AT)).code).toBe('restore');
    expect(await target.opsSetGuard({ level: 'normal', reason: 'quota_recovered', until: null })).toMatchObject({
      level: 'normal',
    });
    const { last } = await settle(target, AT + SECOND, 'restore');
    // Its last step asks for the next alarm at once: the new backup and the pipeline start without waiting for a call.
    expect(last).toEqual({ next: 0, code: 'restore' });
    const done = (await target.backup.getBackupStatus({ name: 'backupStatus' })).restore;
    expect(done).toMatchObject({ state: State.SUCCEEDED, errorCode: '', backup: prefix });
    expect(done?.tables.map((table) => table.table).sort()).toEqual(await tables(source));
    for (const table of done?.tables ?? []) expect(table.restoredRowCount, table.table).toBe(table.expectedRowCount);
    expect(await schema(target)).toEqual(await schema(source));
    const after = await dump(target);
    // Intake resumes from the mailbox's current state: the history cursor is the one difference.
    const meta = (rows: unknown[]) => rows.filter((row) => !JSON.stringify(row).includes('"history_cursor"'));
    expect(meta(after.meta ?? [])).toEqual(meta(before.meta ?? []));
    expect((after.meta ?? []).length).toBe((before.meta ?? []).length - 1);
    for (const table of Object.keys(before)) if (table !== 'meta') expect(after[table], table).toEqual(before[table]);
  });

  it('then backs the restored store up at once and runs the pipeline from the current mailbox, writing nothing', async () => {
    await settle(target, AT + MINUTE, 'backup');
    const latest = await manifestOf(target);
    expect(latest.started_at).toBe('2026-10-03T00:01:00Z');
    // The same rows but the history cursor the restore dropped.
    const rows = (manifest: BackupManifest) =>
      manifest.tables.filter((table) => table.name !== 'meta').map((table) => [table.name, table.rows]);
    const restored = await manifestOf(target, prefix);
    expect(rows(latest)).toEqual(rows(restored));
    expect(latest.tables.find((table) => table.name === 'meta')?.rows).toBe(
      (restored.tables.find((table) => table.name === 'meta')?.rows ?? 0) - 1,
    );
    target.up.gmail.calls.length = 0;
    await target.api.updateSettings({
      settings: create(SettingsSchema, { name: 'settings', mode: Mode.LIVE }),
      updateMask: { paths: ['mode'] },
      requestId: op(),
    });
    await target.tick(AT + 2 * MINUTE);
    const paths = target.up.gmail.calls.map((call) => new URL(call.url).pathname);
    expect(paths.some((path) => path.endsWith('/profile'))).toBe(true);
    expect(paths.some((path) => path.endsWith('/history'))).toBe(false);
    expect(modifies(target)).toEqual([]);
    expect(reasonOf(await rejection(target.backup.restoreBackup({ name: 'backupStatus', backup: prefix })))).toBe(
      'STORE_NOT_EMPTY',
    );
  });

  it('tools/backup-restore.ts downloads it with wrangler, checks every part and loads it into SQLite', async () => {
    const work = await mkdtemp(join(tmpdir(), 'mailsort-restore-'));
    // Each wrangler takes a second or two: it reads the manifest and one table; the stand-in the rest.
    const objects = join(work, 'objects');
    const bucket = await source.mf.getR2Bucket('BACKUPS');
    for (const { key } of (await manifestOf(source, prefix)).tables.flatMap((table) => table.parts)) {
      if (key.startsWith(`${prefix}meta/`)) continue;
      await mkdir(dirname(join(objects, key)), { recursive: true });
      await writeFile(join(objects, key), new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? []));
    }
    const command = join(work, 'wrangler.mjs');
    await writeFile(command, WRANGLER_OR_COPY);
    // Read before the tool runs: spawnSync blocks this process for tens of seconds, and the next request on a
    // connection to workerd that idled through it fails (EPIPE, seen with workerd 1.20261207).
    const names = await tables(source);
    try {
      const tool = (...args: string[]) => spawnSync(process.execPath, [TOOL, ...args], { encoding: 'utf8' });
      const downloaded = tool(
        ...['download', '--backup', prefix, '--out', join(work, 'restore')],
        ...['--local', '--persist-to', source.persistTo],
        ...['--wrangler', [process.execPath, command, objects, WRANGLER].join(' ')],
      );
      expect(downloaded.status, downloaded.stderr).toBe(0);
      expect(downloaded.stdout).toContain(`backup ${prefix}\n`);
      expect(downloaded.stdout).toMatch(/\nPASS flow rows=40\d{3} parts=\d+\n/);
      const verified = tool('verify', '--in', join(work, 'restore'));
      expect(verified.status, verified.stderr).toBe(0);
      const loaded = tool('sqlite', '--in', join(work, 'restore'), '--out', join(work, 'mailsort.sqlite'));
      expect(loaded.status, loaded.stderr).toBe(0);
      expect(loaded.stdout.trim().split('\n').at(-1)).toBe('sqlite PASS');
      for (const table of names) {
        const rows = String((before[table]?.length ?? 0) - (table === 'meta' ? 1 : 0));
        expect(loaded.stdout).toContain(`PASS ${table} rows=${rows}/${rows}\n`);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});

describe('a broken part', () => {
  let source: Harness;
  let target: Harness;
  beforeAll(async () => {
    source = await startHarness({ backups: true });
    await source.step(T0);
    await source.api.initializePriorities({ requestId: op() });
    await settle(source, AT, 'backup');
    target = await startHarness({ backups: true, unsettled: true });
  });
  afterAll(async () => {
    await source.dispose();
    await target.dispose();
  });

  it('fails the restore, which keeps refusing writes and operation runs; the same call after the fix finishes it', async () => {
    const backup = 'backups/2026-10-03T000000Z/';
    const broken = (await manifestOf(source)).tables.find((table) => table.name === 'labels')?.parts[0]?.key ?? '';
    await copyBucket(source, target, (key, data) =>
      key === broken ? data.map((byte, i) => (i === 20 ? byte ^ 1 : byte)) : data,
    );
    await target.backup.restoreBackup({ name: 'backupStatus', backup });
    for (let minute = 0; minute < 8; minute++) await target.tick(AT + minute * MINUTE);
    const failed = (await target.backup.getBackupStatus({ name: 'backupStatus' })).restore;
    expect(failed).toMatchObject({ state: State.FAILED, errorCode: 'part_hash_mismatch' });
    expect(reasonOf(await rejection(target.api.initializePriorities({ requestId: op() })))).toBe('RESTORE_RUNNING');
    // Ops' runOp and getOpRun answer unavailable as while it runs, and write nothing: the ledger may be partly loaded.
    const ledger = () => target.sql(`SELECT * FROM op_runs ORDER BY run_id`);
    const held = await ledger();
    const run = {
      run_id: 'op-2026-10-03-0000dead',
      op: 'backup_now',
      target: null,
      until: null,
      reason: 'backup_stale',
      via: 'agent',
    };
    await expect(target.opsRunOp(run)).rejects.toThrow('unavailable');
    await expect(target.opsGetOpRun(run.run_id)).rejects.toThrow('unavailable');
    expect(await ledger()).toEqual(held);
    // It tries again by itself an hour after it failed; the owner need not wait for that.
    const again = await target.tick(AT + 10 * MINUTE);
    expect(again.code).toBe('restore');
    expect(again.next - AT).toBeGreaterThan(60 * MINUTE);
    expect(again.next - AT).toBeLessThan(68 * MINUTE);

    await copyBucket(source, target);
    const restarted = await target.backup.restoreBackup({ name: 'backupStatus', backup });
    expect(restarted.restore?.state).toBe(State.RUNNING);
    await settle(target, AT + 20 * MINUTE, 'restore');
    const done = (await target.backup.getBackupStatus({ name: 'backupStatus' })).restore;
    expect(done?.state).toBe(State.SUCCEEDED);
    for (const table of done?.tables ?? []) expect(table.restoredRowCount, table.table).toBe(table.expectedRowCount);
  });
});

it("after a switch to a new object (MAILSORT_OBJECT), the former object's alarm ends without a pass", async () => {
  const h = await startHarness();
  try {
    expect(await h.tickOf(`${MAILSORT_OBJECT}-former`, T0)).toEqual({
      result: { next: null, code: 'retired_object' },
      passed: false,
    });
    expect((await h.tickOf(MAILSORT_OBJECT, T0)).passed).toBe(true);
  } finally {
    await h.dispose();
  }
});

describe('a restored state is history: nothing in flight reaches Gmail again', () => {
  let source: Harness;
  let target: Harness;
  beforeAll(async () => {
    source = await startHarness({ backups: true });
    await source.step(T0);
    await setMode(source, Mode.LIVE);
    await source.api.initializePriorities({ requestId: op() });
    deliver(source, mail(1), T0 + MINUTE);
    await source.step(T0 + 2 * MINUTE);
    await source.sql(`UPDATE meta SET value = '0' WHERE key = 'next_model_at'`);
    await source.step(T0 + 3 * MINUTE);
    // A write, an undo and an unread batch the backup catches in flight.
    await source.sql(
      `INSERT INTO ledger (id, message_id, label_id, gmail_label_id, archived, origin, state, create_time, base_labels) VALUES ('0000000aaintend', 'm-in1', 'p2', NULL, 1, 'auto', 'intended', ${String(T0)}, '[]')`,
    );
    await source.sql(
      `INSERT INTO decisions (message_id, thread_id, received_at, decided_at, outcome, label_id, decider) VALUES ('m-in1', 't-in1', ${String(T0)}, ${String(T0)}, 'applied', 'p2', 'claude')`,
    );
    await source.sql(
      `UPDATE ledger SET state = 'undo_intended' WHERE state = 'applied' AND id = (SELECT min(id) FROM ledger WHERE state = 'applied')`,
    );
    await source.sql(
      `INSERT INTO meta (key, value) VALUES ('unread_scan', '{"startedAt":${String(T0)},"listed":false,"pageToken":"next"}')`,
    );
    await source.sql(`INSERT INTO unread_batch (message_id, state) VALUES ('m-u2', 'pending')`);
    await settle(source, AT, 'backup');
    target = await startHarness({ backups: true, unsettled: true });
    await copyBucket(source, target);
  });
  afterAll(async () => {
    checkGoogleCalls(target);
    await source.dispose();
    await target.dispose();
  });

  it('restores itself before its first pass: it asks Gmail nothing and takes no change until then', async () => {
    // Nobody named a backup: the newest complete one (latest.json), the one copied over.
    expect(await target.step(AT)).toMatchObject({ code: 'restoring' });
    expect(reasonOf(await rejection(setMode(target, Mode.LIVE)))).toBe('RESTORE_RUNNING');
    expect((await target.tick(AT)).code).toBe('restore');
    const during = await target.opsStatus();
    expect(during).toMatchObject({ health: 'down', modes: { maintenance: true } });
    expect(during.signals).toContainEqual(expect.objectContaining({ code: 'maintenance_mode', severity: 'critical' }));
    await settle(target, AT + SECOND, 'restore');
    const status = await target.backup.getBackupStatus({ name: 'backupStatus' });
    expect(status.restore).toMatchObject({ state: State.SUCCEEDED, backup: 'backups/2026-10-03T000000Z/' });
    expect(target.up.gmail.calls).toEqual([]);
    expect((await target.opsStatus()).modes).toMatchObject({ maintenance: false });
  });

  it('turns intents into history, ends the unread batch and drops the history cursor', async () => {
    expect(await target.sql(`SELECT state, last_code FROM ledger WHERE id = '0000000aaintend'`)).toEqual([
      { state: 'failed', last_code: 'restored' },
    ]);
    expect(await target.sql(`SELECT outcome FROM decisions WHERE message_id = 'm-in1'`)).toEqual([
      { outcome: 'suggested' },
    ]);
    expect(await target.sql(`SELECT count(*) AS n FROM ledger WHERE state IN ('intended', 'undo_intended')`)).toEqual([
      { n: 0 },
    ]);
    expect(
      await target.sql(`SELECT count(*) AS n FROM ledger WHERE last_code = 'restored' AND state = 'applied'`),
    ).toEqual([{ n: 1 }]);
    expect(await target.sql(`SELECT state FROM unread_batch WHERE message_id = 'm-u2'`)).toEqual([
      { state: 'skipped' },
    ]);
    expect(
      JSON.parse(
        (await target.sql<{ value: string }>(`SELECT value FROM meta WHERE key = 'unread_scan'`))[0]?.value ?? '{}',
      ),
    ).toEqual({ startedAt: T0, listed: true });
    expect(await target.sql(`SELECT value FROM meta WHERE key = 'history_cursor'`)).toEqual([]);
    const installed = await source.sql(`SELECT value FROM meta WHERE key = 'installed_at'`);
    target.up.gmail.calls.length = 0;
    await settle(target, AT + MINUTE, 'backup');
    for (let minute = 2; minute < 6; minute++) await target.tick(AT + minute * MINUTE);
    expect(modifies(target)).toEqual([]);
    expect(await target.sql(`SELECT value FROM meta WHERE key = 'installed_at'`)).toEqual(installed);
    expect(await target.sql(`SELECT count(*) AS n FROM meta WHERE key = 'history_cursor'`)).toEqual([{ n: 1 }]);
  });
});

describe('the monthly restore drill restores the newest backup with this restore into the scratch object', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness({ backups: true });
    await h.step(T0);
    await setMode(h, Mode.LIVE);
    await h.api.initializePriorities({ requestId: op() });
    deliver(h, mail(1), T0 + MINUTE);
    await h.step(T0 + 2 * MINUTE);
  });
  afterAll(async () => {
    checkGoogleCalls(h);
    await h.dispose();
  });

  it('starts after the first complete backup, runs only in the scratch, empties it and reports the pass', async () => {
    // Nothing to drill before the first complete backup.
    expect(await h.kv('own_restore_drill')).toBeNull();
    await settle(h, AT, 'backup');
    const prefix = ((await (await (await h.mf.getR2Bucket('BACKUPS')).get(LATEST))?.json()) as { key: string }).key;
    // The scratch reads the tests' clock once a tick there set it (DEV_MANUAL_ALARMS); with no drill it does nothing.
    expect(await h.drillTick(AT + MINUTE)).toEqual({ next: null, code: 'restore_drill' });
    // The store's call comes between its passes: a pass due goes first.
    const call = async (from: number): Promise<number> => {
      let at = from;
      for (let tick = 0; tick < 20; tick++) {
        const { next, code } = await h.tick(at);
        if (code === 'restore_drill') return at;
        at = Math.max(at + SECOND, next);
      }
      throw new Error('no drill call');
    };
    const started = await call(AT + MINUTE);
    expect(await h.kv('own_restore_drill')).toMatchObject({ running: { started_at: started }, last: null });
    // The scratch's alarm runs the drill's restore steps until it ended.
    let at = started;
    for (let tick = 0; tick < 50 && (await h.drillState())?.phase === 'running'; tick++) {
      await h.drillTick(at);
      at += SECOND;
    }
    expect(await h.drillState()).toMatchObject({ drill: true, phase: 'done', backup: prefix, error_code: '' });
    const verification = (await h.drillState())?.verification as { ok: boolean }[];
    expect(verification.length).toBeGreaterThan(0);
    expect(verification.every((check) => check.ok)).toBe(true);
    // The store reads it back at its next call, five minutes later, and Ops reports the pass.
    const read = await call(started + 5 * MINUTE);
    expect(await h.kv('own_restore_drill')).toMatchObject({
      running: null,
      last: { code: '', backup: prefix },
      last_passed_at: read,
    });
    const status = await h.opsStatus();
    expect((status.counters as Record<string, number>).restore_drill_age_hours).toBe(0);
    expect(
      (status.signals as { code: string }[])
        .map((signal) => signal.code)
        .filter((code) => code.startsWith('restore_drill')),
    ).toEqual([]);
    // The next drill is a month later: until then the store's ticks run its passes. It starts over the emptied scratch,
    // whose tables are this release's again.
    expect((await h.tick(read + SECOND)).code).not.toBe('restore_drill');
    const month = read + 30 * DAY_MS;
    await settle(h, month, 'backup');
    const again = await call(month + MINUTE);
    for (at = again; at < again + 50 * SECOND && (await h.drillState())?.phase === 'running'; at += SECOND)
      await h.drillTick(at);
    expect(await h.drillState()).toMatchObject({ drill: true, phase: 'done', error_code: '' });
    expect((await h.drillState())?.backup).not.toBe(prefix);
  });
});
