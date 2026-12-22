/**
 * Tasks' second copy (src/second-copy.ts) from the jobs object's real Alarm in workerd, through a real service binding
 * with Tasks' props into a fake BackupObjects entrypoint: once Home's status starts the first backup, its parts follow
 * in the manifest's order and the manifest last, byte for byte, none before the backup completed, at most
 * OBJECTS_PER_STEP an Alarm; the status and Ops report it. Without the binding nothing is copied or reported.
 * packages/backup-copy's copy.test.ts covers a lost answer, an existing key and a different one. Synthetic rows only.
 */
import { OBJECTS_PER_STEP } from '@ziyixi/backup-copy';
import type { FakeState } from '@ziyixi/backup-copy/testing';
import { expect, test } from 'vitest';
import { LATEST, MANIFEST } from '../../src/backup-runner.ts';
import { manifestParts } from '../../src/backup-verify.ts';
import { startHarness, type Harness } from './harness.ts';

/** More tasks than one backup step's pages read, so the tasks table takes two parts. */
const TASK_ROWS = 1600;

interface Status {
  counters: Record<string, number>;
  signals: { code: string }[];
  last_backup_at: string | null;
}
interface Jobs {
  backup: { status: string; last_backup_at: number | null } | null;
  second_copy: { status: string; copied_at: number | null; backup_at: number | null; code: string | null };
}

/** One row in each of six tables: with the tasks and the rows the migrations write, more parts than a copy step takes. */
const SMALL_TABLES = [
  "projects(id,title,created_at,updated_at) VALUES('work','Synthetic work',1,1)",
  "sections(id,title,project_id,created_at,updated_at) VALUES('s1','Synthetic section','work',1,1)",
  "labels(id,title,created_at,updated_at) VALUES('l1','synthetic',1,1)",
  "filters(id,title,query,created_at,updated_at) VALUES('f1','Synthetic filter','today',1,1)",
  "weekly_bets(week_start,area,text,created_at,updated_at) VALUES('2026-10-19','work','Synthetic bet',1,1)",
  "completions(id,task_id,title,completed_at,project_id) VALUES('c1','t00001','Synthetic task 1',5,'work')",
];

async function seed(harness: Harness, rows: number) {
  await harness.db.batch([
    ...SMALL_TABLES.map((row) => harness.db.prepare(`INSERT INTO ${row}`)),
    harness.db
      .prepare(
        `INSERT INTO tasks(id,title,description,project_id,label_ids,sort_order,created_at,updated_at)
        SELECT printf('t%05d',value),'Synthetic task '||value,'synthetic “quoted” 汉字 '||value,'work','[]',value+0.5,value,value
        FROM json_each(?)`,
      )
      .bind(JSON.stringify(Array.from({ length: rows }, (_, index) => index))),
  ]);
}

/** Polls Home's view of Tasks until `done` holds (the real Alarm runs in real time). */
async function until(harness: Harness, done: (status: Status) => boolean, limit = 120_000): Promise<Status> {
  const ops = await harness.mf.getWorker('tasks-ops');
  const started = Date.now();
  for (;;) {
    const status = (await (await ops.fetch('https://tasks-ops.internal/')).json()) as Status;
    if (done(status)) return status;
    expect(Date.now() - started).toBeLessThan(limit);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function jobs(harness: Harness): Promise<Jobs> {
  const worker = await harness.mf.getWorker('tasks-jobs');
  return (await (await worker.fetch('https://jobs.internal/')).json()) as Jobs;
}
async function object(bucket: R2Bucket, key: string): Promise<Uint8Array> {
  const stored = await bucket.get(key);
  if (!stored) throw new Error(`Missing ${key}`);
  return new Uint8Array(await stored.arrayBuffer());
}

test('copies the first backup from the Alarm after it completes, the manifest last, a bounded number an Alarm', async () => {
  const harness = await startHarness({ backups: true, copies: true });
  try {
    await seed(harness, TASK_ROWS);
    const status = await until(harness, (current) => current.counters.second_copy_at_ms !== undefined, 180_000);
    const bucket = (await harness.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;
    const latest = JSON.parse(new TextDecoder().decode(await object(bucket, LATEST))) as { key: string };
    const parts = manifestParts(new TextDecoder().decode(await object(bucket, `${latest.key}${MANIFEST}`)), latest.key);
    if (typeof parts === 'string') throw new Error(parts);
    const expected = [...parts.map((part) => part.key), `${latest.key}${MANIFEST}`];
    expect(expected.length).toBeGreaterThan(OBJECTS_PER_STEP);

    const storage = await harness.mf.getWorker('storage');
    const fake = (await (await storage.fetch('https://storage.internal/state')).json()) as FakeState;
    const creates = fake.calls.filter((call) => call.method === 'create');
    expect(creates.map((call) => call.key)).toEqual(expected);
    expect(new Set(creates.map((call) => JSON.stringify(call.props)))).toEqual(
      new Set([JSON.stringify({ app: 'tasks', namespace: 'tasks-copies' })]),
    );
    for (const key of expected) {
      const copied = await storage.fetch(`https://storage.internal/object?key=${encodeURIComponent(key)}`);
      expect(new Uint8Array(await copied.arrayBuffer()), key).toEqual(await object(bucket, key));
    }
    // Nothing before the backup completed; the Alarms a second apart each created at most OBJECTS_PER_STEP.
    const state = await jobs(harness);
    const backupAt = state.backup?.last_backup_at ?? Infinity;
    expect(Math.min(...creates.map((call) => call.at))).toBeGreaterThanOrEqual(backupAt);
    const steps: number[] = [];
    creates.forEach((call, index) => {
      const previous = creates[index - 1];
      if (previous === undefined || call.at - previous.at > 400) steps.push(0);
      steps[steps.length - 1] = (steps.at(-1) ?? 0) + 1;
    });
    expect(steps.length).toBeGreaterThanOrEqual(Math.ceil(expected.length / OBJECTS_PER_STEP));
    expect(Math.max(...steps)).toBeLessThanOrEqual(OBJECTS_PER_STEP);

    expect(state.second_copy).toMatchObject({ status: 'ok', backup_at: backupAt, code: null });
    expect(status.counters.second_copy_backup_at_ms).toBe(backupAt);
    expect(status.counters.second_copy_at_ms).toBe(state.second_copy.copied_at);
    expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
  } finally {
    await harness.dispose();
  }
}, 240_000);

test('without the binding the backup completes, nothing is copied and Ops hears nothing of a copy', async () => {
  const harness = await startHarness({ backups: true });
  try {
    await seed(harness, 10);
    const status = await until(harness, (current) => current.last_backup_at !== null);
    expect(Object.keys(status.counters).filter((name) => name.startsWith('second_copy'))).toEqual([]);
    expect(status.signals.map((signal) => signal.code).filter((code) => code.startsWith('second_copy'))).toEqual([]);
    expect((await jobs(harness)).second_copy).toEqual({
      status: 'not_configured',
      copied_at: null,
      backup_at: null,
      code: null,
      since: null,
    });
  } finally {
    await harness.dispose();
  }
}, 240_000);
