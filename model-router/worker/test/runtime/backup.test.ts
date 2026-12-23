/**
 * The daily jobs of RouterEngine (src/upkeep.ts) on real D1, R2 and SQLite: the backup of every ended request and of
 * each text still kept (src/backup.ts), the drill that proves it (src/drill.ts), its restore with
 * ../../../tools/backup-restore.ts into an empty database and bucket, and the cleanup. entry.ts runs the object's steps
 * at the times they are due, without waiting for them. The job itself (steps, retries, retention, manual ones) is
 * packages/backup-kit's and tested there. Synthetic requests only.
 */
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, URL as NodeURL } from 'node:url';
import { LATEST, MANIFEST } from '@ziyixi/backup-kit';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { BACKUP_FORMAT, REQUESTS } from '../../src/backup.ts';
import type { UpkeepReport } from '../../src/upkeep.ts';
import { putTexts, readBackup, restoreSql, verifyRestore } from '../../../tools/backup-restore.ts';
import type { DrillAnswer } from './entry.ts';
import { gemini, type Harness, present, seedCost, startHarness } from './harness.ts';

const MINUTE = 60_000;
const DAY = 86_400_000;
/** More texts than one page looks at. */
const TEXTS = 60;
const MIGRATIONS = fileURLToPath(new NodeURL('../../../migrations/', import.meta.url));

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => {
  await h.dispose();
});

const run = (from: number, until = from + 10 * MINUTE) => h.hook('run', { from, until }) as Promise<UpkeepReport>;
const drill = () => h.hook('drill') as Promise<DrillAnswer>;
const newest = async () => ((await present(await h.backups.get(LATEST)).json()) as { key: string }).key;

/** A synthetic request that ended `ago`, whose text ends in `expires`; its text is in the bucket unless told. */
async function request(id: string, record: object, { state = 'succeeded', expires = DAY, text = true, ago = 0 } = {}) {
  const started = Date.now() - ago - MINUTE;
  const key = `requests/newsletter/${id}.json`;
  if (text) await h.bucket.put(key, JSON.stringify({ input: `Synthetic “${id}”\n汉字 🙂`, output: "it's" }));
  await h.db
    .prepare('INSERT INTO requests VALUES (?,?,?,?,?,?,?,?,?,?)')
    .bind(
      id,
      'newsletter',
      gemini,
      state,
      started,
      state === 'running' ? null : started + 1000,
      key,
      Date.now() + expires,
      'hash',
      JSON.stringify(record),
    )
    .run();
}

it('names every column of the migrated table, with its primary key', async () => {
  const { results } = await h.db.prepare('PRAGMA table_info(requests)').all<{ name: string; pk: number }>();
  expect(results.map((column) => column.name)).toEqual(REQUESTS.columns);
  expect(results.filter((column) => column.pk > 0).map((column) => column.name)).toEqual(REQUESTS.key);
});

it('backs up every ended request and each text still kept, and proves it with its own drill', async () => {
  await h.models.generate({ model: gemini, input: 'Synthetic recorded input' });
  for (let n = 0; n < TEXTS; n += 1)
    await request(`text-${String(n)}`, { generation: { n }, content_available: true }, { ago: n * MINUTE });
  await request('first-records', { output: '', usage: {} });
  await request('no-text', { generation: {}, content_available: false }, { text: false });
  await request('expired', { generation: {}, content_available: true }, { text: false, expires: -1000 });
  await request('running', { generation: {}, content_available: true }, { text: false, state: 'running' });

  expect(await h.status()).toMatchObject({ health: 'ok', signals: [], last_backup_at: null });
  const report = await run(Date.now());
  expect(report.backup).toMatchObject({ status: 'ok', last_key: await newest() });
  expect(report.drill?.last).toMatchObject({ code: '', backup: expect.any(String) as string });
  expect(await h.status()).toMatchObject({ health: 'ok', signals: [], counters: { restore_drill_age_hours: 0 } });
}, 60_000);

/** The newest backup as the restore tool's download leaves it: manifest.json and parts/<key>. */
async function download(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'router-restore-'));
  const prefix = await newest();
  for (const { key } of (await h.backups.list({ prefix })).objects) {
    const file = key === prefix + MANIFEST ? join(root, MANIFEST) : join(root, 'parts', key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, new Uint8Array(await present(await h.backups.get(key)).arrayBuffer()));
  }
  return root;
}

it('is restored by the owner’s tool, request for request and text for text', async () => {
  const root = await download();
  const target = new DatabaseSync(':memory:');
  try {
    const manifest = JSON.parse(await readFile(join(root, MANIFEST), 'utf8')) as { format: string };
    expect(manifest.format).toBe(BACKUP_FORMAT);
    const backup = readBackup(root);
    // One generated call, the seeded ones and the first records; no running one.
    expect(backup.requests).toHaveLength(TEXTS + 4);
    expect(backup.texts.size).toBe(TEXTS + 2);

    target.exec('CREATE TABLE d1_migrations(name TEXT)');
    for (const name of (await readdir(MIGRATIONS)).filter((file) => file.endsWith('.sql')).sort()) {
      target.exec(await readFile(join(MIGRATIONS, name), 'utf8'));
      target.prepare('INSERT INTO d1_migrations VALUES (?)').run(name);
    }
    const sql = restoreSql(backup);
    target.exec(sql);
    target.exec(sql);
    const read = (query: string) => target.prepare(query).all() as Record<string, unknown>[];
    expect(verifyRestore(backup, read)).toMatchObject({ ok: true });
    const live = await h.db.prepare("SELECT * FROM requests WHERE state<>'running' ORDER BY id").all();
    expect(read('SELECT * FROM requests ORDER BY id').map((row) => ({ ...row }))).toEqual(live.results);
    target.exec("UPDATE requests SET input_hash = 'other' WHERE id = 'text-1'");
    expect(verifyRestore(backup, read).ok).toBe(false);

    const restored = new Map<string, string>();
    const put = (key: string, path: string) => {
      restored.set(key, readFileSync(path, 'utf8'));
    };
    putTexts(backup, { name: 'router-restore-bodies', put }, join(root, 'text.json'));
    for (const [key, text] of restored) expect(text, key).toBe(await present(await h.bucket.get(key)).text());
    expect(restored.size).toBe(TEXTS + 2);
  } finally {
    target.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it('finds a part that is gone, changed or not what the manifest says, and leaves no table behind', async () => {
  const prefix = await newest();
  const [texts] = (await h.backups.list({ prefix: `${prefix}bodies/` })).objects;
  const [requests] = (await h.backups.list({ prefix: `${prefix}requests/` })).objects;
  expect(await drill()).toMatchObject({ code: '', verification: [{ ok: true }, { ok: true }], tables: 0 });
  for (const { key } of [present(texts), present(requests)]) {
    const good = await present(await h.backups.get(key)).arrayBuffer();
    await h.backups.put(key, 'Synthetic other bytes');
    expect(await drill(), key).toMatchObject({ code: 'part_hash_mismatch', tables: 0 });
    await h.backups.delete(key);
    expect((await drill()).code, key).toBe('part_missing');
    await h.backups.put(key, good);
  }
  expect((await drill()).code).toBe('');
}, 60_000);

it('ends what is too old at its slot, once a day, and backs up again after it', async () => {
  const before = await newest();
  await seedCost(h, 1, { started: Date.now() - 91 * DAY });
  const old = () => h.db.prepare('SELECT count(*) AS n FROM requests WHERE started_ms < ?').bind(Date.now() - 90 * DAY);
  expect(await old().first('n')).toBe(1);
  const report = await run(Date.now() + 25 * 60 * MINUTE);
  expect(await old().first('n')).toBe(0);
  expect(report.backup?.status).toBe('ok');
  expect(report.backup?.last_key).not.toBe(before);
}, 60_000);

it('fails, and says so, rather than leave out a text its request says is kept', async () => {
  await request('lost', { generation: {}, content_available: true }, { text: false, expires: 10 * DAY });
  // The test before backs up for a slot at most 25 h 10 min from now, so the next one is due at most 70 min after two days.
  const report = await run(Date.now() + 2 * DAY, Date.now() + 2 * DAY + 120 * MINUTE);
  expect(report.backup?.status).toBe('failed');
  const { signals } = await h.status();
  expect(signals.map((signal) => signal.code)).toContain('backup_failed');
  expect(JSON.stringify([report, signals])).not.toContain('lost');
}, 60_000);
