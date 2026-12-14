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
import { CODE_FORMAT, codeStaying, planCode } from '../src/code-retention.ts';
import { GRACE_MS, KEEP, planRetention, type ListedFile } from '../src/copy-retention.ts';
import { MANIFEST } from '../src/drill.ts';
import { KV_MANIFEST_FORMAT } from '../src/kv-backup.ts';
import { KV_COPY_KEEP, KV_COPY_ROOT, kvCopyRetention, type KvCopyBucket } from '../src/kv-copy.ts';
import { COPY_KEEP, COPY_ROOT, copyRetention, type CopyBucket } from '../src/vps-copy.ts';

const vpsEntry = cleanup('storage-vps-copy');
const kvEntry = cleanup('storage-kv-copy');
const rollingEntry = cleanup('storage-copy');
const codeEntry = cleanup('storage-code-copy');

it('is registered with its real keep, as pinning', () => {
  expect(vpsEntry).toMatchObject({ keep: COPY_KEEP, pins_proven: true });
  expect(kvEntry).toMatchObject({ keep: KV_COPY_KEEP, pins_proven: true });
  expect(rollingEntry).toMatchObject({ keep: KEEP, pins_proven: true });
  expect(codeEntry).toMatchObject({ keep: KEEP, pins_proven: true });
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

/** The code backup's run folder of `copy`: `backups/<month>/<job start>/`. */
const codeRun = (copy: CaseCopy): string => {
  const stamp = copyTime(copy).toISOString().slice(0, 19).replaceAll(':', '') + 'Z';
  return `backups/${stamp.slice(0, 7)}/${stamp}/`;
};

it('retires only what the contract allows on every case for storage-code-copy, never a part a staying run names', async () => {
  let retired = 0;
  const wrong = await checkCases(codeEntry, (scene) => {
    let revision = 0;
    const now = copyTime(scene.current).getTime() + GRACE_MS + 86_400_000;
    const listed = (key: string): ListedFile => ({
      key,
      revision: 'rev' + String(++revision),
      size_bytes: 1,
      content_hash: 'a'.repeat(64),
      modified_at: copyTime(scene.current).getTime(),
    });
    // Every complete run names its own part and, like the week's full bundle, the oldest complete run's.
    const base = scene.copies.find((copy) => copy.complete);
    const texts = new Map<string, string>();
    const backups = scene.copies.flatMap((copy) => {
      const part = listed(codeRun(copy) + 'todofy/incremental-0001.part');
      if (!copy.complete) return [part];
      const parts = [part.key, ...(base === undefined ? [] : [codeRun(base) + 'todofy/incremental-0001.part'])];
      texts.set(
        codeRun(copy),
        JSON.stringify({
          format: CODE_FORMAT,
          repositories: [{ name: 'todofy', bundles: parts.map((key) => ({ kind: 'full', parts: [{ key }] })) }],
        }),
      );
      return [part, listed(codeRun(copy) + MANIFEST)];
    });
    const stamp = (copy: CaseCopy) => codeRun(copy).split('/')[2] ?? '';
    const drills = scene.proven === null ? [] : [listed(`drills/2026/${stamp(scene.proven)}.json`)];
    const input = { namespace: 'code-copies', backups, assets: [], drills, now };
    const referenced = new Set<string>();
    for (const prefix of codeStaying(input).staying) {
      const named = JSON.parse(texts.get(prefix) ?? '{}') as {
        repositories: { bundles: { parts: { key: string }[] }[] }[];
      };
      for (const bundle of named.repositories[0]?.bundles ?? [])
        for (const part of bundle.parts) referenced.add(part.key);
    }
    const plan = planCode({ ...input, referenced });
    const keys = new Set(plan.entries.map((entry) => entry.key));
    for (const key of referenced) expect(keys.has(key)).toBe(false);
    const deleted = scene.copies.filter((copy) =>
      keys.has(codeRun(copy) + (copy.complete ? MANIFEST : 'todofy/incremental-0001.part')),
    );
    retired += deleted.length;
    return Promise.resolve(deleted.map((copy) => copy.id));
  });
  expect(wrong).toEqual([]);
  expect(retired).toBeGreaterThan(0);
});
