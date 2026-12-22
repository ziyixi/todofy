/**
 * The daily backup (src/backup.ts) from the LinksBackup object's own Alarm (src/backup-object.ts) in workerd, on real D1
 * and R2: started by Home's first status, every row of every table in it, and restored with ../../../tools/backup-restore.ts
 * into an empty database row for row. The job itself (steps, retries, retention, manual ones) is
 * packages/backup-kit's and tested there. Synthetic rows only.
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BACKUP_FORMAT, BACKUP_TABLES } from '../../src/backup.ts';
import { readBackup, RESTORE_ORDER, restoreSql } from '../../../tools/backup-restore.ts';
import { startHarness, type Harness } from './harness.ts';

/** More rows than one page holds. */
const LINKS = 600;
const REVISIONS_PER_LINK = 4;
const REQUESTS = 30;
const MIGRATIONS = fileURLToPath(new NodeURL('../../../migrations/', import.meta.url));

let h: Harness;
let bucket: R2Bucket;
beforeAll(async () => {
  h = await startHarness({ backups: true });
  bucket = (await h.mf.getR2Bucket('BACKUPS', 'links')) as unknown as R2Bucket;
  const keys = Array.from({ length: LINKS }, (_, n) => n);
  // Quotes, backslashes, newlines, CJK and emoji in every text column a person writes; some links deleted or expiring.
  await h.sql(
    `INSERT INTO links (key, target, path_mode, visibility, description, tags, expire_time, create_time, update_time,
       delete_time, purge_time, revision, revision_time, etag)
     SELECT printf('k%04d', value), 'https://example.com/p/' || value || '?q="x"&r=\\',
       CASE value % 3 WHEN 0 THEN 'exact' WHEN 1 THEN 'append' ELSE 'template' END,
       CASE value % 2 WHEN 0 THEN 'private' ELSE 'public' END,
       'Synthetic link ' || value || ' it''s “quoted” 汉字 🙂' || char(10) || 'second line',
       '["tag-' || (value % 7) || '","t"]', CASE WHEN value % 11 = 0 THEN 1800000000000 END, 1000 + value,
       2000 + value, CASE WHEN value % 13 = 0 THEN 3000 END, CASE WHEN value % 13 = 0 THEN 4000000000000 END,
       ${String(REVISIONS_PER_LINK)}, 2000 + value, printf('%016x', value)
     FROM json_each(?)`,
    JSON.stringify(keys),
  );
  await h.sql(
    `INSERT INTO link_revisions (key, revision, create_time, target, path_mode, visibility, description, tags, expire_time)
     SELECT l.key, r.value, 1000 + r.value, l.target || '/r' || r.value, l.path_mode, l.visibility,
       substr(l.description || ' ' || hex(randomblob(60)), 1, 200), l.tags, l.expire_time
     FROM links l, json_each('[1,2,3,4]') r`,
  );
  await h.sql(
    `INSERT INTO request_log (request_id, method, name, response, create_time)
     SELECT printf('%08x-0000-4000-8000-%012x', value, value), 'CreateLink', printf('links/k%04d', value),
       '{"name":"links/k' || value || '","note":"a \\"quoted\\" reply"}', 5000 + value FROM json_each(?)`,
    JSON.stringify(Array.from({ length: REQUESTS }, (_, n) => n)),
  );
  // A NUL inside a text value travels too.
  await h.sql(
    "UPDATE link_revisions SET description = 'nul' || char(0) || 'inside' WHERE key = 'k0001' AND revision = 2",
  );
});
afterAll(async () => {
  await h.dispose();
});

it('names every table and column of the migrated schema, with its primary key', async () => {
  const tables = await h.sql<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name <> 'd1_migrations' ORDER BY name",
  );
  expect(tables.map((table) => table.name)).toEqual(BACKUP_TABLES.map((table) => table.name).sort());
  for (const table of BACKUP_TABLES) {
    const info = await h.sql<{ name: string; pk: number }>(`PRAGMA table_info(${table.name})`);
    expect(
      info.map((column) => column.name),
      table.name,
    ).toEqual(table.columns);
    const key = info.filter((column) => column.pk > 0).sort((a, b) => a.pk - b.pk);
    expect(
      key.map((column) => column.name),
      table.name,
    ).toEqual(table.key);
  }
  // The restore tool loads the same tables in the same order.
  expect(RESTORE_ORDER).toEqual(BACKUP_TABLES.map((table) => table.name));
});

/** The backup's objects as the restore tool's download leaves them: manifest.json and parts/<key>. */
async function download(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'links-restore-'));
  for (const { key } of (await bucket.list({ prefix })).objects) {
    const file = key === prefix + MANIFEST ? join(root, MANIFEST) : join(root, 'parts', key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, new Uint8Array((await (await bucket.get(key))?.arrayBuffer()) ?? new ArrayBuffer(0)));
  }
  return root;
}

it('backs up from its Alarm once Home asked for the status, and restores row for row', async () => {
  const status = async () => {
    const answer = await h.ops('status');
    if (!('ok' in answer)) throw new Error(answer.error);
    return answer.ok as { health: string; signals: unknown[]; last_backup_at: string | null };
  };
  // No backup yet: the first status arms the Alarm, and the job starts at once.
  expect(await status()).toMatchObject({ app: 'links', health: 'ok', signals: [], last_backup_at: null });
  await h.backupsDone(1);
  const done = await status();
  expect(done).toMatchObject({ health: 'ok', signals: [], last_backup_at: expect.any(String) as string });
  expect(Date.now() - Date.parse(done.last_backup_at ?? '')).toBeLessThan(60_000);

  const { key } = JSON.parse((await (await bucket.get(LATEST))?.text()) ?? '') as { key: string };
  expect(key).toMatch(/^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/);
  const root = await download(key);
  try {
    const manifest = JSON.parse(await readFile(join(root, MANIFEST), 'utf8')) as Record<string, unknown>;
    const mark = {
      update_time: 2000 + LINKS - 1,
      rows: { links: LINKS, link_revisions: LINKS * REVISIONS_PER_LINK, request_log: REQUESTS },
    };
    expect(manifest).toMatchObject({
      format: BACKUP_FORMAT,
      links: { schema_version: '0001_init.sql', change_mark: { start: mark, end: mark } },
    });
    const restored = new DatabaseSync(':memory:');
    for (const file of (await readdir(MIGRATIONS)).sort()) restored.exec(await readFile(MIGRATIONS + file, 'utf8'));
    const { sql, dropped } = restoreSql(readBackup(root));
    expect(dropped).toBe(0);
    restored.exec(sql);
    for (const { name, columns, key: order } of BACKUP_TABLES) {
      const query = `SELECT json_array(${columns.join(',')}) AS r FROM ${name} ORDER BY ${order.join(',')}`;
      expect(restored.prepare(query).all(), name).toEqual(await h.sql(query));
    }
  } finally {
    await rm(root, { recursive: true });
  }
  // Codes and counts only.
  expect(h.logs.join('\n')).not.toMatch(/k0\d{3}|example\.com|Synthetic/);
});
