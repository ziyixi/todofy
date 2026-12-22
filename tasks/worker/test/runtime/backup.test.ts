/**
 * The daily backup (src/backup.ts) from the jobs object's own Alarm (src/jobs.ts) in workerd, on real D1 and R2: started
 * by Home's first status, every row of every table in it, and restored by an account with an empty database, row for row.
 * The job itself (steps, retries, retention, manual ones, the second copy, the check) and the restore's steps are
 * packages/backup-kit's and tested there. Synthetic rows only.
 */
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type D1Table, LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { BACKUP_FORMAT, BACKUP_TABLES } from '../../src/backup.ts';
import { startHarness, type Harness } from './harness.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const TASKS = BACKUP_TABLES.find(({ name }) => name === 'tasks') as D1Table;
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
    harness.db.prepare("INSERT INTO task_inbox_days(source,day,requests) VALUES('watch','2030-10-21',1)"),
    harness.db.prepare("INSERT INTO reminder_settings VALUES('settings',1,15,0,7)"),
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
  // Tasks as an edit while the backup ran leaves them: a project, a section, a parent and a label it does not hold.
  await harness.db.batch([
    harness.db.prepare('DROP TRIGGER task_references_insert'),
    harness.db.prepare(
      `INSERT INTO tasks(id,title,kind,project_id,section_id,parent_id,label_ids,created_at,updated_at) VALUES
      ('adrift','Adrift','task','newer','newer','','["newer"]',5,5),
      ('adrift-step','Adrift step','step','','','newer','[]',5,5)`,
    ),
  ]);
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
const rowsOf = async (from: Harness, { columns, name, key }: D1Table) =>
  (await from.db.prepare(`SELECT json_array(${columns.join(',')}) AS r FROM ${name} ORDER BY ${key.join(',')}`).all())
    .results;
const statusOf = async (from: Harness) =>
  (await (await (await from.mf.getWorker('tasks-ops')).fetch('https://tasks-ops.internal/')).json()) as {
    modes: { maintenance: boolean };
    counters: Record<string, number>;
    last_backup_at: string | null;
  };
const backedUp = (from: Harness) =>
  expect.poll(async () => (await statusOf(from)).last_backup_at, { timeout: 30_000, interval: 250 }).not.toBeNull();
const bucketOf = async (from: Harness) => (await from.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;

test("backs up from Home's first status, and a new account restores it row for row", async () => {
  expect((await statusOf(harness)).last_backup_at).toBeNull();
  await backedUp(harness);
  expect((await statusOf(harness)).counters.backup_age_seconds).toBeLessThan(60);

  const bucket = await bucketOf(harness);
  const { key } = JSON.parse((await (await bucket.get(LATEST))?.text()) ?? '') as { key: string };
  const manifest = JSON.parse((await (await bucket.get(key + MANIFEST))?.text()) ?? '') as Record<string, unknown>;
  const newest = (await harness.db.prepare('SELECT max(sequence) AS n FROM changes').first<number>('n')) ?? 0;
  const migrations = (await readdir(join(HERE, '../../../migrations'))).filter((name) => name.endsWith('.sql')).sort();
  expect(manifest).toMatchObject({
    format: BACKUP_FORMAT,
    tasks: { schema_version: migrations.at(-1), change_sequence: { start: newest, end: newest } },
  });

  // Another account with the same bucket and a migrated, empty database.
  const fresh = await startHarness({ backups: true });
  try {
    const copy = await bucketOf(fresh);
    for (const { key: name } of (await bucket.list()).objects)
      await copy.put(name, (await (await bucket.get(name))?.arrayBuffer()) ?? '');
    const catalog = () => fresh.fetch('/api/tasks/v1/catalog');
    const refused = await catalog();
    expect([refused.status, await refused.text()]).toEqual([503, expect.stringContaining('RESTORE_RUNNING')]);
    const inbox = await fresh.mf.getWorker('tasks-inbox-watch');
    const create = JSON.stringify({ request_id: randomUUID(), title: 'Too early' });
    const early = await inbox.fetch('https://tasks-inbox.internal/', { method: 'POST', body: create });
    expect(await early.json()).toEqual({ error: 'unavailable' });
    await expect.poll(async () => (await catalog()).status, { timeout: 30_000, interval: 250 }).toBe(200);

    for (const table of BACKUP_TABLES) {
      const rows = await rowsOf(harness, table);
      expect(rows.length, table.name).toBeGreaterThan(0);
      if (table.name === 'tasks') continue;
      expect(await rowsOf(fresh, table), table.name).toEqual(rows);
    }
    // The task that named a project and a label the backup lacks is in the Inbox; the others are as they were.
    const changed = new Set((await rowsOf(fresh, TASKS)).map(({ r }) => r));
    const lost = (await rowsOf(harness, TASKS)).filter(({ r }) => !changed.has(r));
    expect(lost.map(({ r }) => (JSON.parse(String(r)) as string[])[0])).toEqual(['adrift', 'adrift-step']);
    const adrift =
      "SELECT id,kind,project_id,section_id,parent_id,label_ids FROM tasks WHERE id LIKE 'adrift%' ORDER BY id";
    expect((await fresh.db.prepare(adrift).all()).results).toEqual([
      { id: 'adrift', kind: 'task', project_id: '', section_id: '', parent_id: '', label_ids: '[]' },
      { id: 'adrift-step', kind: 'task', project_id: '', section_id: '', parent_id: '', label_ids: '[]' },
    ]);
    // What no backup holds: the labels' index, and a feed that goes on far past every cursor of the lost database.
    const labels = 'SELECT count(*) AS n FROM task_labels';
    expect(await fresh.db.prepare(labels).first('n')).toBe(TASK_ROWS + 1);
    expect(await fresh.db.prepare('SELECT count(*) AS n FROM changes').first('n')).toBe(0);
    await fresh.db.prepare("UPDATE tasks SET title='After' WHERE id='t0001'").run();
    const page = await fresh.fetch(`/api/tasks/v1/changes?page_token=${String(newest + 7)}`);
    expect(await page.json()).toMatchObject({ changes: [{ name: 'tasks/t0001' }] });
    await backedUp(fresh);
    expect((await statusOf(fresh)).modes).toEqual({ maintenance: false });
  } finally {
    await fresh.dispose();
  }
}, 120_000);

test('no route or binding method exports a backup', async () => {
  expect((await harness.fetch('/api/tasks/v1/backup')).status).toBe(404);
  const binding = await harness.mf.getWorker('tasks-read-write');
  const answer = await binding.fetch('https://tasks.internal/backup', { method: 'POST', body: '{"table":""}' });
  expect(answer.status).toBe(404);
});
