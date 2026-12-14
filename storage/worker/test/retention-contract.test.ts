/**
 * Storage's cleanups against contracts/backup-retention-v1 (tools/backup-contract): copyRetention (the VPS backups' copy
 * in R2), kvCopyRetention (the KV store's) and planRetention (the rolling retention Storage plans for the apps' second
 * copies in Dropbox). On every case Lean exports, each copy one deletes must be one the contract lets it delete. Each runs
 * after a copy completed (the case's current copy, the newest). Their registry entries must state their real keep.
 * Synthetic objects only.
 */
import { expect, it } from 'vitest';
import {
  CaseBucket,
  checkCases,
  cleanup,
  copyPrefix,
  copyTime,
  prefixBackups,
  type CaseCopy,
} from '../../../tools/backup-contract/cases.mts';
import { GRACE_MS, KEEP, planRetention, type ListedFile } from '../src/copy-retention.ts';
import { MANIFEST } from '../src/drill.ts';
import { KV_MANIFEST_FORMAT } from '../src/kv-backup.ts';
import { KV_COPY_KEEP, KV_COPY_ROOT, kvCopyRetention, type KvCopyBucket } from '../src/kv-copy.ts';
import { COPY_KEEP, COPY_ROOT, copyRetention, type CopyBucket } from '../src/vps-copy.ts';

const vpsEntry = cleanup('storage-vps-copy');
const kvEntry = cleanup('storage-kv-copy');
const rollingEntry = cleanup('storage-copy');

it('is registered with its real keep, as pinning', () => {
  expect(vpsEntry).toMatchObject({ keep: COPY_KEEP, pins_proven: true });
  expect(kvEntry).toMatchObject({ keep: KV_COPY_KEEP, pins_proven: true });
  expect(rollingEntry).toMatchObject({ keep: KEEP, pins_proven: true });
});

it('retires only what the contract allows on every case for storage-copy', async () => {
  let retired = 0;
  const wrong = await checkCases(rollingEntry, (scene) => {
    let revision = 0;
    const listed = (key: string): ListedFile => ({
      key,
      revision: 'rev' + String(++revision),
      size_bytes: 1,
      content_hash: 'a'.repeat(64),
      modified_at: copyTime(scene.current).getTime(),
    });
    const backups = scene.copies.flatMap((copy) => [
      listed(copyPrefix(copy) + 'tables/a/00001.ndjson.gz'),
      ...(copy.complete ? [listed(copyPrefix(copy) + MANIFEST)] : []),
    ]);
    const plan = planRetention({
      namespace: 'tasks-copies',
      backups,
      evidence: [],
      referenced: new Set(),
      proven: scene.proven === null ? undefined : copyPrefix(scene.proven),
      // A day after the grace period, so the grace hides nothing the rules would let it retire.
      now: copyTime(scene.current).getTime() + GRACE_MS + 86_400_000,
    });
    const deleted = scene.copies.filter((copy) => plan.entries.some((entry) => entry.key.startsWith(copyPrefix(copy))));
    retired += deleted.length;
    return Promise.resolve(deleted.map((copy) => copy.id));
  });
  expect(wrong).toEqual([]);
  // The cases reach copies it does retire, so the check above is not empty.
  expect(retired).toBeGreaterThan(0);
});

it('deletes only what the contract allows on every case for storage-vps-copy', async () => {
  const wrong = await prefixBackups(vpsEntry, {
    root: `${COPY_ROOT}backups/`,
    manifest: MANIFEST,
    run: (bucket, _current, proven) => copyRetention(bucket as unknown as CopyBucket, proven?.slice(COPY_ROOT.length)),
  });
  expect(wrong).toEqual([]);
});

const kvBaseKey = (copy: CaseCopy): string =>
  `manifests/${copyTime(copy).toISOString().slice(0, 19).replaceAll(':', '')}Z-base.json`;

it('deletes only what the contract allows on every case for storage-kv-copy while preserving referenced objects', async () => {
  const sharedHash = 'a'.repeat(64);
  const wrong = await checkCases(kvEntry, async (scene) => {
    const store = new CaseBucket();
    await store.bucket.put(`${KV_COPY_ROOT}objects/${sharedHash}`, 'shared');
    const uniqueHashes = new Map<number, string>();
    for (const copy of scene.copies) {
      const hash = copy.id.toString(16).padStart(64, '0');
      uniqueHashes.set(copy.id, hash);
      await store.bucket.put(`${KV_COPY_ROOT}objects/${hash}`, `copy-${String(copy.id)}`);
      const manifestKey = KV_COPY_ROOT + kvBaseKey(copy);
      if (copy.complete) {
        await store.bucket.put(
          manifestKey,
          JSON.stringify({
            format: KV_MANIFEST_FORMAT,
            kind: 'base',
            created_at: copyTime(copy).toISOString(),
            objects: [
              { key: `objects/${sharedHash}`, sha256: sharedHash, bytes: 6 },
              { key: `objects/${hash}`, sha256: hash, bytes: 6 },
            ],
          }),
        );
      } else {
        await store.bucket.put(manifestKey, '{');
      }
    }
    const proven = scene.proven === null ? undefined : kvBaseKey(scene.proven);
    await kvCopyRetention(store.bucket as unknown as KvCopyBucket, proven);
    const deletedIds: number[] = [];
    for (const copy of scene.copies) {
      const exists = store.objects.has(KV_COPY_ROOT + kvBaseKey(copy));
      if (!exists) {
        deletedIds.push(copy.id);
      } else if (copy.complete) {
        expect(store.objects.has(`${KV_COPY_ROOT}objects/${sharedHash}`)).toBe(true);
        expect(store.objects.has(`${KV_COPY_ROOT}objects/${uniqueHashes.get(copy.id) ?? ''}`)).toBe(true);
      }
    }
    return deletedIds;
  });
  expect(wrong).toEqual([]);
});
