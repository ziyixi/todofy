import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { after } from 'node:test';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { migrationStatements } from './migrations.mjs';

export const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export async function buildWorker(options) {
  const {
    contents,
    entryPoints,
    sourcefile = 'worker-entry.ts',
    external = ['cloudflare:workers'],
  } = typeof options === 'string' ? { contents: options } : options;
  const result = await build({
    ...(entryPoints ? { entryPoints } : { stdin: { contents, resolveDir: ROOT, sourcefile, loader: 'ts' } }),
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    conditions: ['browser'],
    external,
    write: false,
  });
  return result.outputFiles[0].text;
}

export function createMiniflare(options) {
  const base = { compatibilityDate: '2026-12-16', modules: true };
  const v4 = options.workers
    ? {
        host: '127.0.0.1',
        port: 0,
        ...options,
        workers: options.workers.map((worker) => ({ ...base, ...worker })),
      }
    : { ...base, host: '127.0.0.1', port: 0, ...options };
  return new Miniflare(convertV4MiniflareOptions(v4));
}

export async function migrateD1(db) {
  const directory = join(ROOT, 'migrations');
  for (const name of (await readdir(directory)).filter((file) => file.endsWith('.sql')).sort()) {
    const sql = await readFile(join(directory, name), 'utf8');
    await db.batch(migrationStatements(sql).map((statement) => db.prepare(statement)));
  }
  return db;
}

/** Every table's rows, for `resetD1`. */
export async function snapshotD1(db) {
  const { results } = await db
    .prepare("SELECT type,name,sql FROM sqlite_master WHERE type IN('table','trigger') AND name NOT GLOB '_cf_*'")
    .all();
  const tables = results.filter((row) => row.type === 'table' && !row.name.startsWith('sqlite_'));
  const rows = [];
  for (const { name } of tables) rows.push([name, (await db.prepare(`SELECT * FROM ${name}`).all()).results]);
  return { rows, triggers: results.filter((row) => row.type === 'trigger') };
}

/** Puts exactly the snapshot's rows back, in one batch and with the triggers off. */
export async function resetD1(db, { rows, triggers }) {
  await db.batch([
    db.prepare('PRAGMA defer_foreign_keys=on'),
    ...triggers.map(({ name }) => db.prepare(`DROP TRIGGER ${name}`)),
    ...rows.map(([table]) => db.prepare(`DELETE FROM ${table}`)),
    ...rows.flatMap(([table, values]) =>
      values.map((row) =>
        db
          .prepare(
            `INSERT INTO ${table}(${Object.keys(row).join(',')}) VALUES(${Object.keys(row)
              .map(() => '?')
              .join(',')})`,
          )
          .bind(...Object.values(row)),
      ),
    ),
    ...triggers.map(({ sql }) => db.prepare(sql)),
  ]);
}

export async function emptyBucket(bucket) {
  for (;;) {
    const { objects } = await bucket.list();
    if (!objects.length) return;
    await bucket.delete(objects.map((object) => object.key));
  }
}

/** Source of `unpaced(state)`, for the object a test coordinator gives MailCoordinator. The coordinator paces itself: its
 * next Alarm is at least a second ahead (schedule()), a maintenance phase waits a second for the next one, and the first
 * Alarms wait five for the capacity ledger (capacityReady). Unpaced, those waits are 10 ms, so a maintenance cycle or a
 * parse and its delivery take only their own work; every later due time is kept. The real pace runs in
 * native-backup-runner-runtime.test.mjs ("the platform Alarm finishes a native backup"). */
export const UNPACED = `
function unpaced(state) {
  const through = (target, own) => new Proxy(target, { get(_, name) {
    if (Object.hasOwn(own, name)) return own[name]
    const value = Reflect.get(target, name, target)
    return typeof value === 'function' ? value.bind(target) : value
  } })
  const setAlarm = time => {
    const now = Date.now()
    if (time !== now + 1000 && time !== now + 5000) return state.storage.setAlarm(time)
    state.storage.sql.exec('UPDATE control SET value=? WHERE id=1 AND value<=?', now, now + 1000)
    return state.storage.setAlarm(now + 10)
  }
  return through(state, { storage: through(state.storage, { setAlarm }) })
}`;
/** Source for the fetch of a test object, whose own `state` and the request's `path` it reads: POST /__forget drops all
 * the object stores (jobs, Alarm, ledgers) and ends it, so the next request meets a new one. */
export const FORGET = `if (path === '/__forget') {
  await state.storage.deleteAlarm(); await state.storage.deleteAll(); await state.storage.sync(); state.abort('forgotten');
}`;
/** Sends it with `send(path)`, which fails: the object ends without an answer. */
export async function forget(send) {
  const answer = await send('/__forget').catch(() => null);
  if (answer?.ok || answer?.status === 404) throw new Error('the test object did not forget');
}

/** A pool of runtimes for one test file. Starting one (workerd, then every migration) costs a second or more; giving a
 * used one back as new costs a few calls. `start(key)` answers `{ close, reset }` and whatever the tests use, where
 * `reset()` leaves no state of the last test: the object's storage, D1 and the buckets. `take(key)` answers an idle
 * runtime of that key or a new one, `give(key, runtime)` resets it for the next test. One that cannot be reset (a busy
 * machine drops a connection now and then) is closed instead, so the next test starts its own. Whatever still runs at
 * the end is closed, or the file would never end. */
export function runtimePool(start) {
  const idle = new Map(),
    running = new Set();
  const close = async (runtime) => {
    running.delete(runtime);
    await runtime.close();
  };
  after(async () => {
    for (const runtime of [...running]) await close(runtime);
  });
  return {
    async take(key) {
      const runtime = idle.get(key)?.pop() ?? (await start(key));
      running.add(runtime);
      return runtime;
    },
    async give(key, runtime) {
      try {
        await runtime.reset();
      } catch (error) {
        console.warn('a used runtime was closed, not reset:', error);
        return close(runtime);
      }
      idle.set(key, [...(idle.get(key) ?? []), runtime]);
    },
  };
}

export async function startRuntime({
  prefix = 'mail-hero-runtime-',
  script,
  entry,
  d1 = 'DB',
  d1Worker,
  persist = true,
  ...options
} = {}) {
  const temp = persist ? await mkdtemp(join(tmpdir(), prefix)) : null;
  const workerScript = script ?? (entry ? await buildWorker(entry) : undefined);
  const persistence = temp
    ? {
        ...(options.d1Databases || options.workers ? { d1Persist: join(temp, 'd1') } : {}),
        ...(options.r2Buckets || options.workers ? { r2Persist: join(temp, 'r2') } : {}),
        ...(options.durableObjects || options.workers ? { durableObjectsPersist: join(temp, 'do') } : {}),
      }
    : {};
  const mf = createMiniflare({
    ...(workerScript ? { script: workerScript } : {}),
    ...persistence,
    ...options,
  });
  await mf.ready;
  const db =
    d1 && (options.d1Databases?.[d1] || d1Worker) ? await migrateD1(await mf.getD1Database(d1, d1Worker)) : null;
  async function close() {
    await mf.dispose();
    if (temp) await rm(temp, { recursive: true, force: true });
  }
  return { mf, db, temp, close };
}
