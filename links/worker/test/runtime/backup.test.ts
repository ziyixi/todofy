/**
 * The daily backup (src/backup.ts) from the LinksBackup object's own Alarm (src/backup-object.ts) in workerd, on real D1
 * and R2: started by Home's first status, every row of every table in it, and restored by the object of a new account into
 * its empty database row for row. The job itself (steps, retries, retention, manual ones) and what a restore refuses
 * are packages/backup-kit's and tested there. Synthetic rows only.
 */
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { BACKUP_FORMAT, BACKUP_TABLES } from '../../src/backup.ts';
import { reasonOf, startHarness, type Harness } from './harness.ts';

/** More rows than one page holds. */
const LINKS = 600;
const REVISIONS_PER_LINK = 4;
const REQUESTS = 30;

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
  // Revisions of a link written after the job read the links: one of a new link, one more of an old one.
  await h.sql(
    `INSERT INTO link_revisions SELECT 'late', 1, create_time, target, path_mode, visibility, '', tags, NULL
     FROM link_revisions WHERE key = 'k0002' AND revision = 1
     UNION ALL SELECT key, 5, create_time, target, path_mode, visibility, '', tags, NULL
     FROM link_revisions WHERE key = 'k0002' AND revision = 1`,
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
});

const status = async (from: Harness) => {
  const answer = await from.ops('status');
  if (!('ok' in answer)) throw new Error(answer.error);
  return answer.ok as { health: string; modes: object; signals: unknown[]; last_backup_at: string | null };
};
const LINK = '/_/api/v1/links/k0001';

it('backs up from its Alarm once Home asked for the status, and a new account restores it row for row', async () => {
  // No backup yet: the first status arms the Alarm, and the job starts at once.
  expect(await status(h)).toMatchObject({ app: 'links', health: 'ok', signals: [], last_backup_at: null });
  await h.backupsDone(1);
  const done = await status(h);
  expect(done).toMatchObject({ health: 'ok', signals: [], last_backup_at: expect.any(String) as string });
  expect(Date.now() - Date.parse(done.last_backup_at ?? '')).toBeLessThan(60_000);

  const { key } = JSON.parse((await (await bucket.get(LATEST))?.text()) ?? '') as { key: string };
  expect(key).toMatch(/^backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/$/);
  const mark = {
    update_time: 2000 + LINKS - 1,
    rows: { links: LINKS, link_revisions: LINKS * REVISIONS_PER_LINK + 2, request_log: REQUESTS },
  };
  expect(await (await bucket.get(key + MANIFEST))?.json()).toMatchObject({
    format: BACKUP_FORMAT,
    links: { schema_version: '0001_init.sql', change_mark: { start: mark, end: mark } },
  });

  // Another account with the same bucket and an empty database: its first request finds what is to be done.
  const fresh = await startHarness({ backups: true });
  try {
    const copy = (await fresh.mf.getR2Bucket('BACKUPS', 'links')) as unknown as R2Bucket;
    for (const { key: name } of (await bucket.list()).objects)
      await copy.put(name, (await (await bucket.get(name))?.arrayBuffer()) ?? '');
    const refused = await fresh.get(LINK);
    expect([refused.status, reasonOf(refused.body)]).toEqual([503, 'RESTORE_RUNNING']);
    await vi.waitFor(
      async () => {
        expect((await fresh.get(LINK)).status).toBe(200);
      },
      { timeout: 20_000, interval: 100 },
    );
    for (const { name, columns, key: order } of BACKUP_TABLES) {
      // The two revisions without their link's row were of an edit while the job ran.
      const query = `SELECT json_array(${columns.join(',')}) AS r FROM ${name}
        ${name === 'link_revisions' ? `WHERE key <> 'late' AND revision <= ${String(REVISIONS_PER_LINK)}` : ''} ORDER BY ${order.join(',')}`;
      expect(await fresh.sql(query), name).toEqual(await h.sql(query));
    }
    expect(await fresh.sql('SELECT count(*) AS n FROM link_revisions')).toEqual([{ n: LINKS * REVISIONS_PER_LINK }]);
    await fresh.backupsDone(1);
    expect(await status(fresh)).toMatchObject({ health: 'ok', modes: { maintenance: false }, signals: [] });
  } finally {
    await fresh.dispose();
  }
  // Codes and counts only.
  expect([...h.logs, ...fresh.logs].join('\n')).not.toMatch(/k0\d{3}|example\.com|Synthetic/);
});
