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

it('keeps the newest seven copies and the drilled one, and trashes the older ones only after a drill passed', async () => {
  const source = stateStore();
  seed(source, 3000);
  const memory = new MemoryBucket();
  await backupJob(source, memory, SLOT);
  current = await harness(false, { drills: true, retention: '["home-copies"]' });
  current.provider.childrenOnly = true;
  const now = Date.now();
  const copies = Array.from({ length: 10 }, (_, day) => folder(now - day * DAY - 3_600_000));
  const text = new TextDecoder();
  for (const copy of copies)
    for (const [key, object] of memory.objects) {
      if (!key.startsWith(PREFIX)) continue;
      const bytes = key.endsWith('manifest.json')
        ? new TextEncoder().encode(text.decode(object.data).replaceAll(PREFIX, copy))
        : object.data.slice();
      current.provider.files.set(COPY + copy + key.slice(PREFIX.length), {
        bytes,
        revision: 'synthetic' + String(current.provider.files.size + 1),
      });
    }
  const files = current.provider.files;
  const oldest = copies[9] ?? '';
  const before = [...files.keys()].filter((path) => path.startsWith(COPY + oldest)).length;
  await current.connect();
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
  expect(manifests[0]).toMatch(/\/\.storage-cleanup\/rolling-\d{8}t\d{6}z\.json$/);
}, 120_000);
