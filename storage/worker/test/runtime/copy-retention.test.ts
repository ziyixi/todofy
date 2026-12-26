/**
 * Rolling retention of a second copy through the real Worker in workerd (src/copy-retention.ts), with RESTORE_DRILLS on
 * and `home-copies` under BACKUP_ROLLING_RETENTION: ten daily copies of one backup made by the real backup code on
 * node:sqlite (test/backup-fixture.ts) sit in the fake Dropbox. Nothing leaves before a drill proves a copy; once the
 * newest passes its drill, Storage writes its own cleanup manifest for the copies older than the newest seven and its
 * cleanup moves them into the namespace's trash, leaving every kept copy as it was. Synthetic data only.
 */
import { afterEach, expect, it } from 'vitest';
import { MemoryBucket, backupJob, closeStores, seed, stateStore } from '../backup-fixture.ts';
import { harness } from './harness.ts';

const SLOT = Date.parse('2026-11-28T06:13:00Z');
const PREFIX = 'backups/2026-11-28T061300Z/';
const COPY = '/namespaces/home-copies/';
const DAY = 86_400_000;

let current: Awaited<ReturnType<typeof harness>> | undefined;
afterEach(async () => {
  await current?.dispose();
  current = undefined;
  closeStores();
});

/** The backup folder of a job started at `at`: backups/YYYY-MM-DDTHHMMSSZ/. */
function folder(at: number): string {
  return (
    'backups/' +
    new Date(at)
      .toISOString()
      .slice(0, 19)
      .replaceAll(':', '')
      .replace(/\.\d+$/, '') +
    'Z/'
  );
}

/** The backup folders (backups/<name>/) of the copy's paths that `pattern` matches, its first group the folder. */
function folders(files: ReadonlyMap<string, unknown>, pattern: RegExp): string[] {
  const names = new Set<string>();
  for (const path of files.keys()) {
    const match = pattern.exec(path);
    if (match?.[1] !== undefined) names.add(match[1]);
  }
  return [...names].sort();
}

const KEPT = /^\/namespaces\/home-copies\/(backups\/[^/]+\/)/;
const TRASHED = /^\/namespaces\/home-copies\/\.storage-trash\/rolling-[^/]+\/(backups\/[^/]+\/)/;

/** The Worker with drills and retention on, and what puts one more copy of a backup of `rows` rows into its Dropbox. */
async function withCopies(rows: number) {
  const source = stateStore();
  seed(source, rows);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  const app = await harness(false, { drills: true, retention: '["home-copies"]' });
  current = app;
  app.provider.childrenOnly = true;
  const { files } = app.provider;
  const text = new TextDecoder();
  const add = (copy: string): void => {
    for (const [key, object] of memory.objects) {
      if (!key.startsWith(PREFIX)) continue;
      const bytes = key.endsWith('manifest.json')
        ? new TextEncoder().encode(text.decode(object.data).replaceAll(PREFIX, copy))
        : object.data.slice();
      const revision = 'synthetic' + String(files.size + 1);
      files.set(COPY + copy + key.slice(PREFIX.length), { bytes, revision });
    }
  };
  return { app, files, add };
}

it('keeps the newest seven copies and the drilled one, and trashes the older ones only after a drill passed', async () => {
  const { app, files, add } = await withCopies(3000);
  const now = Date.now();
  const copies = Array.from({ length: 10 }, (_, day) => folder(now - day * DAY - 3_600_000));
  copies.forEach(add);
  const oldest = copies[9] ?? '';
  const before = [...files.keys()].filter((path) => path.startsWith(COPY + oldest)).length;
  await app.connect();
  const trashed = (): string[] => folders(files, TRASHED);
  // The batch moves a few files a step: wait until all three folders' files are in the trash.
  const inTrash = () => [...files.keys()].filter((path) => TRASHED.test(path)).length;
  for (let attempt = 0; attempt < 400 && inTrash() < 3 * before; attempt++)
    await new Promise((resolve) => setTimeout(resolve, 150));
  // The drill proved the newest copy; the three oldest moved whole into the trash, the newest seven stayed.
  expect(trashed()).toEqual(copies.slice(7).sort());
  expect(folders(files, KEPT)).toEqual(copies.slice(0, 7).sort());
  expect([...files.keys()].filter((path) => path.includes('.storage-trash/') && path.includes(oldest))).toHaveLength(
    before,
  );
  const manifests = [...files.keys()].filter((path) => path.startsWith(COPY + '.storage-cleanup/'));
  expect(manifests).toHaveLength(1);
  // Only the manifest went through Storage. The synthetic source files were preloaded in the provider.
  const manifest = files.get(manifests[0] ?? '');
  expect(manifest).toBeDefined();
  const overview = await (
    await app.owner('overview')
  ).json<{
    quota: { namespaces: { name: string; used_bytes?: number }[] };
  }>();
  const namespace = overview.quota.namespaces.find(({ name }) => name === 'namespaces/home-copies');
  expect(namespace?.used_bytes).toBe(manifest?.bytes.byteLength);
  expect(manifests[0]).toMatch(/\/\.storage-cleanup\/rolling-\d{8}t\d{6}z\.json$/);
}, 120_000);

it('starts no plan where the owner moved a batch back while the plan was being written', async () => {
  const { app, files, add } = await withCopies(300);
  const now = Date.now();
  for (let day = 0; day < 8; day += 1) add(folder(now - day * DAY - 3_600_000));
  await app.connect();
  const overview = async () =>
    (await app.owner('overview')).json<{
      cleanup_batches?: { manifest_id: string; state: string }[];
      quota: { namespaces: { name: string; cleanup_enabled: boolean }[] };
    }>();
  const until = async (done: () => boolean | Promise<boolean>): Promise<void> => {
    for (let attempt = 0; attempt < 600 && !(await done()); attempt += 1)
      await new Promise((resolve) => setTimeout(resolve, 100));
  };
  await until(async () => (await overview()).cleanup_batches?.[0]?.state === 'trashed');
  const first = (await overview()).cleanup_batches?.[0];
  expect(first?.state).toBe('trashed');
  // One more old copy, and the next plan due at once; its manifest takes a while to be written.
  add(folder(now - 9 * DAY - 3_600_000));
  await app.restart((database) => {
    database.prepare("DELETE FROM _cf_KV WHERE key = 'copy_retention'").run();
  });
  const plans = () => [...files.keys()].filter((path) => path.startsWith(COPY + '.storage-cleanup/')).length;
  app.provider.commitMs = 5000;
  const commits = app.provider.commits.length;
  void app.owner('overview');
  await until(() => app.provider.commits.length > commits);
  expect(plans()).toBe(1);
  const run = await app.ops('runOp', {
    run_id: `op-${new Date().toISOString().slice(0, 10)}-00000022`,
    op: 'restore_trash',
    target: 'home-copies:' + (first?.manifest_id ?? ''),
    until: null,
    reason: 'owner_decision',
    via: 'owner_home',
  });
  expect(run).toMatchObject({ ok: { state: 'running' } });
  expect(plans()).toBe(1);
  app.provider.commitMs = 0;
  await until(() => plans() === 2);
  await until(async () => (await overview()).cleanup_batches?.[0]?.state === 'restored');
  const after = await overview();
  expect(after.cleanup_batches).toMatchObject([{ manifest_id: first?.manifest_id, state: 'restored' }]);
  expect(after.quota.namespaces.find(({ name }) => name === 'namespaces/home-copies')?.cleanup_enabled ?? false).toBe(
    false,
  );
}, 180_000);
