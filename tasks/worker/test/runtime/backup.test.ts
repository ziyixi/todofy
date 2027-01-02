/**
 * The daily backup (src/backup.ts) from the jobs object's own Alarm (src/jobs.ts) in workerd, on real D1 and R2: started
 * by Home's first status, every row of every table in it, and restored as ../../../docs/backup.md rehearses, with
 * ../../../tools/backup-restore.ts and wrangler into a new local D1, row for row. The job itself (steps, retries,
 * retention, manual ones, the second copy, the check) is packages/backup-kit's and tested there. Synthetic rows only.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { BACKUP_FORMAT, BACKUP_TABLES } from '../../src/backup.ts';
import { startHarness, type Harness } from './harness.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOOL = join(HERE, '../../../tools/backup-restore.ts');
const WRANGLER = process.env.BAZEL_WRANGLER
  ? resolve(process.env.TEST_SRCDIR ?? '', process.env.TEST_WORKSPACE ?? '', process.env.BAZEL_WRANGLER)
  : join(HERE, '../../node_modules/.bin/wrangler');
/** More tasks than one page holds. */
const TASK_ROWS = 1600;

let harness: Harness;
async function make(kind: string, body: Record<string, unknown>): Promise<{ id: string; name: string; etag: string }> {
  const response = await harness.mutate('POST', `/api/tasks/v1/${kind}?request_id=${randomUUID()}`, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json() as Promise<{ id: string; name: string; etag: string }>;
}

beforeAll(async () => {
  harness = await startHarness({ backups: true });
  const project = await make('projects', {
    title: 'Synthetic backup project',
    color: '#246fe0',
  });
  const section = await make('sections', {
    title: 'Synthetic section',
    project_id: project.id,
  });
  const label = await make('labels', { title: 'Synthetic backup label' });
  await make('filters', {
    title: 'Synthetic filter',
    query: 'today',
    color: '#db4035',
  });
  const objective = await make('objectives', {
    title: 'Synthetic annual direction',
    year: 2030,
  });
  const result = await make('keyResults', {
    title: 'Synthetic annual result',
    objective_id: objective.id,
  });
  await make('goalProgress', {
    key_result_id: result.id,
    note: 'Synthetic backup evidence',
  });
  const parent = await make('tasks', {
    key_result_id: result.id,
    title: 'Synthetic parent “quoted” 中文',
    description: "It's a\nmulti-line synthetic description",
    project_id: project.id,
    section_id: section.id,
    label_ids: [label.id],
  });
  const child = await make('tasks', {
    title: 'Synthetic child',
    parent_id: parent.id,
    kind: 'step',
  });
  const done = await harness.mutate('POST', `/api/tasks/v1/${child.name}:complete`, {
    etag: child.etag,
    request_id: randomUUID(),
  });
  expect(done.status, await done.clone().text()).toBe(200);
  await harness.db.prepare('UPDATE tasks SET sort_order=1.25 WHERE id=?').bind(parent.id).run();
  // A Focus queue row and a time record; the migration seeds the idle timer.
  await harness.db.batch([
    harness.db
      .prepare(
        "INSERT INTO day_steps(day,task_id,position,done_at,created_at,updated_at) VALUES('2030-10-21',?,1.5,2,1,2)",
      )
      .bind(child.id),
    harness.db
      .prepare(
        "INSERT INTO focus_entries(id,task_id,day,seconds,started_at,source,area,created_at,updated_at) VALUES('synthetic-entry',?,'2030-10-21',1500,1,'timer','work',2,2)",
      )
      .bind(child.id),
    // A dependency and a Bet; the migration seeds the Review board.
    harness.db
      .prepare(
        'INSERT INTO task_dependencies(task_id,prerequisite_id,baseline_count,created_at,updated_at) VALUES(?,?,0,3,3)',
      )
      .bind(parent.id, child.id),
    harness.db.prepare(
      "INSERT INTO weekly_bets(week_start,area,text,created_at,updated_at) VALUES('2030-10-21','work','Synthetic goal',3,3)",
    ),
    // A GTD day, a review, a route and a TaskInbox day; the migration seeds the mail categories.
    harness.db
      .prepare("INSERT INTO gtd_week_commitments(week_start,task_id,created_at) VALUES('2030-10-21',?,4)")
      .bind(parent.id),
    harness.db.prepare(
      "INSERT INTO gtd_days(day,scope,open,age_0_7,age_8_14,age_15_30,age_31_plus,oldest_days,overdue,undated,computed_at) VALUES('2030-10-21','all',2,2,0,0,0,1,0,2,4)",
    ),
    harness.db
      .prepare("INSERT INTO weekly_reviews(week,state,task_id,created_at) VALUES('2030-W43','created',?,4)")
      .bind(parent.id),
    harness.db
      .prepare("INSERT INTO task_inbox_routes(source,project_id,updated_at) VALUES('home',?,4)")
      .bind(project.id),
    harness.db.prepare("INSERT INTO reminder_settings VALUES('settings',1,15,0,7)"),
    harness.db.prepare("INSERT INTO commitment_reset VALUES('reset','2030-10-21','2030-11-03','2030-11-04',1,5,5)"),
    harness.db.prepare("INSERT INTO task_inbox_days(source,day,requests) VALUES('watch','2030-10-21',1)"),
  ]);
  // Quotes, line breaks and CJK in every text a person writes, and places between two others with all their digits.
  await harness.db
    .prepare(
      `INSERT INTO tasks(id,title,description,project_id,label_ids,sort_order,created_at,updated_at)
      SELECT printf('t%04d',value),'Synthetic task '||value,'it''s “quoted” 汉字 "x" \\'||char(10)||value,?,?,
      value+1.0/3,value,value FROM json_each(?)`,
    )
    .bind(project.id, JSON.stringify([label.id]), JSON.stringify(Array.from({ length: TASK_ROWS }, (_, n) => n)))
    .run();
});
afterAll(async () => {
  await harness.dispose();
});

test('the column lists are every column of every table a restore needs', async () => {
  const tables = await harness.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name NOT IN ('d1_migrations','changes','task_labels') ORDER BY name",
    )
    .all<{ name: string }>();
  expect(tables.results.map((row) => row.name)).toEqual(BACKUP_TABLES.map((table) => table.name).sort());
  for (const table of BACKUP_TABLES) {
    const info = await harness.db.prepare(`PRAGMA table_info(${table.name})`).all<{ name: string; pk: number }>();
    expect(table.columns, table.name).toEqual(info.results.map((column) => column.name));
    expect(table.key, table.name).toEqual(info.results.filter((column) => column.pk).map((column) => column.name));
  }
});

/** Each table's rows as JSON, in key order. */
const rowsOf = ({ columns, name, key }: (typeof BACKUP_TABLES)[number]) =>
  `SELECT json_array(${columns.join(',')}) AS r FROM ${name} ORDER BY ${key.join(',')}`;

/** The restored database's file, as wrangler keeps a local D1. */
async function restoredDatabase(directory: string): Promise<DatabaseSync> {
  const files = (await readdir(directory, { recursive: true })).filter((name) => /[0-9a-f]{64}\.sqlite$/u.test(name));
  expect(files).toHaveLength(1);
  return new DatabaseSync(join(directory, files[0] ?? ''), { readOnly: true });
}

test("backs up from Home's first status, and the backup restores row for row", async () => {
  const ops = await harness.mf.getWorker('tasks-ops');
  const status = async () =>
    (await (await ops.fetch('https://tasks-ops.internal/')).json()) as {
      health: string;
      counters: Record<string, number>;
      last_backup_at: string | null;
    };
  expect((await status()).last_backup_at).toBeNull();
  await expect.poll(async () => (await status()).last_backup_at, { timeout: 30_000, interval: 250 }).not.toBeNull();
  expect((await status()).counters.backup_age_seconds).toBeLessThan(60);

  const bucket = (await harness.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;
  const { key } = JSON.parse((await (await bucket.get(LATEST))?.text()) ?? '') as { key: string };
  const manifest = JSON.parse((await (await bucket.get(key + MANIFEST))?.text()) ?? '') as Record<string, unknown>;
  const newest = await harness.db.prepare('SELECT max(sequence) AS n FROM changes').first<number>('n');
  const migrations = (await readdir(join(HERE, '../../../migrations'))).filter((name) => name.endsWith('.sql')).sort();
  expect(manifest).toMatchObject({
    format: BACKUP_FORMAT,
    tasks: { schema_version: migrations.at(-1), change_sequence: { start: newest, end: newest } },
  });

  const work = await mkdtemp(join(tmpdir(), 'tasks-restore-'));
  try {
    const tool = (command: string, ...args: string[]) =>
      execFileSync('node', [TOOL, command, ...args], { encoding: 'utf8' });
    const wrangler = (...args: string[]) =>
      execFileSync(WRANGLER, args, {
        env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
        stdio: 'pipe',
      });
    const executable = process.env.BAZEL_WRANGLER ? ['--wrangler', WRANGLER] : [];
    const restore = join(work, 'restore');
    tool('download', '--out', restore, '--local', '--persist-to', harness.persistTo, ...executable);
    const config = join(work, 'restore.toml');
    tool('config', '--database-name', 'tasks-restore', '--database-id', randomUUID(), '--out', config);
    const target = ['--local', '--persist-to', join(work, 'd1'), '--config', config];
    wrangler('d1', 'migrations', 'apply', 'DB', ...target);
    tool('sql', '--in', restore, '--out', join(work, 'restore.sql'));
    wrangler('d1', 'execute', 'DB', ...target, '--file', join(work, 'restore.sql'));
    const verified = tool('verify', '--in', restore, ...target, ...executable);
    expect(verified.trim().split('\n').at(-1)).toBe('verify PASS');

    const restored = await restoredDatabase(join(work, 'd1'));
    for (const table of BACKUP_TABLES) {
      const { results } = await harness.db.prepare(rowsOf(table)).all();
      expect(results.length, table.name).toBeGreaterThan(0);
      expect(restored.prepare(rowsOf(table)).all(), table.name).toEqual(results);
    }
    restored.close();
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}, 120_000);

test('no route or binding method exports a backup', async () => {
  expect((await harness.fetch('/api/tasks/v1/backup')).status).toBe(404);
  const binding = await harness.mf.getWorker('tasks-read-write');
  const answer = await binding.fetch('https://tasks.internal/backup', { method: 'POST', body: '{"table":""}' });
  expect(answer.status).toBe(404);
});
