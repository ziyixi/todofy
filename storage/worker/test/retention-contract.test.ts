/**
 * copyRetention, the VPS backups' second copy, against contracts/backup-retention-v1 (tools/backup-contract): on every
 * case Lean exports, each copy it deletes must be one the contract lets it delete. It runs after a copy completed (the
 * case's current copy, the newest). Its registry entry must state COPY_KEEP. Synthetic objects only.
 */
import { expect, it } from 'vitest';
import {
  CaseBucket,
  checkCases,
  cleanup,
  copyTime,
  prefixBackups,
  type CaseCopy,
} from '../../../tools/backup-contract/cases.mts';
import { MANIFEST } from '../src/drill.ts';
import { KV_MANIFEST_FORMAT } from '../src/kv-backup.ts';
import { KV_COPY_KEEP, KV_COPY_ROOT, kvCopyRetention, type KvCopyBucket } from '../src/kv-copy.ts';
import { COPY_KEEP, COPY_ROOT, copyRetention, type CopyBucket } from '../src/vps-copy.ts';

const vpsEntry = cleanup('storage-vps-copy');
const kvEntry = cleanup('storage-kv-copy');

it('is registered with its real keep, as pinning', () => {
  expect(vpsEntry).toMatchObject({ keep: COPY_KEEP, pins_proven: true });
  expect(kvEntry).toMatchObject({ keep: KV_COPY_KEEP, pins_proven: true });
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
