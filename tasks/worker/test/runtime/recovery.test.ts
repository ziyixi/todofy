/** An interrupted recovery can already have rows. Only the owner and authorized bindings may ever write Tasks. */
import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { fakeMail } from './fake-mail.ts';
import { startHarness, type Harness } from './harness.ts';

test('an interrupted restore blocks every Tasks caller but leaves access checks and the mail proxy intact', async () => {
  const mail = fakeMail();
  const fresh = await startHarness({ backups: true, mail: (request) => mail.handle(request) });
  try {
    await fresh.db.batch([
      fresh.db.prepare('CREATE TABLE restore_running (backup TEXT NOT NULL, found INTEGER NOT NULL CHECK (found = 0))'),
      fresh.db.prepare("INSERT INTO restore_running VALUES ('backups/2026-12-01T100000Z/', 0)"),
      fresh.db.prepare("INSERT INTO tasks(id,title,created_at,updated_at) VALUES ('existing','Partial',1,1)"),
    ]);
    const path = '/api/tasks/v1/catalog';
    const owner = await fresh.fetch(path);
    expect(owner.status).toBe(503);
    expect(await owner.text()).toContain('RESTORE_RUNNING');
    const requestId = randomUUID();
    const create = `/api/tasks/v1/tasks?request_id=${requestId}`;
    const task = { title: 'Too early' };
    expect((await fresh.mutate('POST', create, task)).status).toBe(503);
    const binding = await fresh.mf.getWorker('tasks-read-write');
    const address = 'https://tasks.internal';
    const write = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(task) };
    expect((await binding.fetch(address + create, write)).status).toBe(503);
    const reader = await fresh.mf.getWorker('tasks-read');
    expect((await reader.fetch(address + create, write)).status).toBe(403);
    const proxy = '/api/mail/v1/mailItems?page_size=10';
    expect((await fresh.fetch(proxy)).status).toBe(200);
    expect((await binding.fetch(address + proxy)).status).toBe(200);
    const inbox = await fresh.mf.getWorker('tasks-inbox-watch');
    const early = await inbox.fetch('https://tasks-inbox.internal/', {
      method: 'POST',
      body: JSON.stringify({ request_id: requestId, title: 'Incoming' }),
    });
    expect(await early.json()).toEqual({ error: 'unavailable' });
    expect(await fresh.db.prepare('SELECT count(*) AS n FROM tasks').first('n')).toBe(1);
    expect(await fresh.db.prepare('SELECT count(*) AS n FROM requests').first('n')).toBe(0);
    const ops = await fresh.mf.getWorker('tasks-ops');
    const status = await ops.fetch('https://tasks-ops.internal/');
    expect(await status.json()).toMatchObject({ modes: { maintenance: true } });
  } finally {
    await fresh.dispose();
  }
});

const bucket = async (account: Harness) => (await account.mf.getR2Bucket('BACKUPS', 'tasks')) as unknown as R2Bucket;

async function waitForBackup(account: Harness) {
  const ops = await account.mf.getWorker('tasks-ops');
  const status = async () => {
    const result = await ops.fetch('https://tasks-ops.internal/');
    return (await result.json()) as { modes: { maintenance: boolean }; last_backup_at: string | null };
  };
  await expect.poll(async () => (await status()).last_backup_at, { timeout: 30_000, interval: 250 }).not.toBeNull();
  expect((await status()).modes.maintenance).toBe(false);
}

/** A snapshot can span an edit. These two synthetic tasks refer to changes newer than the catalog in the copy. */
async function interruptedEdit(account: Harness): Promise<number> {
  await account.db.batch([
    account.db.prepare("INSERT INTO labels(id,title,created_at,updated_at) VALUES ('keep','Keep',1,1)"),
    account.db.prepare('DROP TRIGGER task_references_insert'),
    account.db
      .prepare(`INSERT INTO tasks(id,title,kind,project_id,section_id,parent_id,label_ids,key_result_id,created_at,updated_at) VALUES
       ('adrift','Adrift','task','newer','newer','','["keep","newer"]','newer',5,5),
       ('adrift-step','Adrift step','step','','','newer','[]','',5,5)`),
  ]);
  return (await account.db.prepare('SELECT max(sequence) AS n FROM changes').first<number>('n')) ?? 0;
}

async function copyEarlierBackup(source: Harness, fresh: Harness): Promise<void> {
  const from = await bucket(source);
  const to = await bucket(fresh);
  for (const { key } of (await from.list()).objects) {
    const entry = await from.get(key);
    if (!entry) throw new Error('Missing fixture part');
    if (!key.endsWith('/manifest.json')) {
      await to.put(key, await entry.arrayBuffer());
      continue;
    }
    // A previous release has no reminder_settings table. All other table parts are the daily job's actual output.
    const manifest = (await entry.json()) as { tasks: { schema_version: string; tables: { name: string }[] } };
    manifest.tasks.schema_version = '0014_task_places.sql';
    manifest.tasks.tables = manifest.tasks.tables.filter(({ name }) => name !== 'reminder_settings');
    await to.put(key, JSON.stringify(manifest));
  }
}

test('restore a prior migration, repair references, preserve new defaults and resume the feed and backups', async () => {
  const source = await startHarness({ backups: true });
  const fresh = await startHarness({ backups: true });
  try {
    const cursor = await interruptedEdit(source);
    await waitForBackup(source);
    await copyEarlierBackup(source, fresh);
    await expect
      .poll(async () => (await fresh.fetch('/api/tasks/v1/catalog')).status, {
        timeout: 30_000,
        interval: 250,
      })
      .toBe(200);
    const rows = await fresh.db
      .prepare('SELECT id,kind,project_id,section_id,parent_id,label_ids,key_result_id FROM tasks ORDER BY id')
      .all();
    const reset = { kind: 'task', project_id: '', section_id: '', parent_id: '', key_result_id: '' };
    expect(rows.results).toEqual([
      { ...reset, id: 'adrift', label_ids: '["keep"]' },
      { ...reset, id: 'adrift-step', label_ids: '[]' },
    ]);
    expect((await fresh.db.prepare('SELECT * FROM task_labels').all()).results).toEqual([
      { task_id: 'adrift', label_id: 'keep' },
    ]);
    expect(await fresh.db.prepare('SELECT count(*) AS n FROM changes').first('n')).toBe(0);
    const preferences = await fresh.fetch('/api/tasks/v1/reminderSettings');
    expect(await preferences.json()).toMatchObject({ timed: true, summary_hour: 9, daily_summary: true });
    const path = '/api/tasks/v1/tasks/adrift';
    const { etag } = (await (await fresh.fetch(path)).json()) as { etag: string };
    const edit = () =>
      fresh.mutate('PATCH', `${path}?request_id=${randomUUID()}&update_mask=title&etag=${etag}`, {
        name: 'tasks/adrift',
        title: 'After',
      });
    expect((await edit()).status).toBe(200);
    expect((await edit()).status).toBe(409);
    const page = await fresh.fetch(`/api/tasks/v1/changes?page_token=${String(cursor + 7)}`);
    expect(await page.json()).toMatchObject({ changes: [{ name: 'tasks/adrift' }] });
    await waitForBackup(fresh);
  } finally {
    await fresh.dispose();
    await source.dispose();
  }
}, 90_000);
