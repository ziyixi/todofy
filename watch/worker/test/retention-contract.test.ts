/**
 * applyRetention against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each backup
 * it deletes after a scheduled job must be one the contract lets it delete. The evidence copies are not backups: the
 * cases' manifests name none and the store holds none. Its registry entry must state KEEP. Synthetic objects only.
 */
import { expect, it, vi } from 'vitest';
import { CaseBucket, cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { applyRetention, BACKUP_ROOT, EVIDENCE_ROOT, KEEP, MANIFEST } from '../src/backup.ts';
import type { Store } from '../src/store.ts';

const entry = cleanup('watch');
const store = { all: () => [], run: () => undefined } as unknown as Store;

it('is registered with its real keep, as pinning', () => {
  expect(entry).toMatchObject({ keep: KEEP, pins_proven: true });
});

it('deletes only what the contract allows on every case', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const wrong = await prefixBackups(entry, {
    root: BACKUP_ROOT,
    manifest: MANIFEST,
    manifestBody: JSON.stringify({ trigger: 'scheduled', tables: [], evidence: { objects: [] } }),
    run: (bucket, current, proven) => applyRetention(store, bucket as unknown as R2Bucket, current, proven),
  });
  expect(wrong).toEqual([]);
});

it('keeps evidence objects referenced by a pinned proven backup past KEEP', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const caseBucket = new CaseBucket();
  const day = (n: number) => `${BACKUP_ROOT}2026-01-${String(n).padStart(2, '0')}T112300Z/`;
  const provenPrefix = day(1);
  const retiredPrefix = day(2);
  await caseBucket.bucket.put(`${EVIDENCE_ROOT}pinned-obj`, 'synthetic');
  await caseBucket.bucket.put(`${EVIDENCE_ROOT}doomed-obj`, 'synthetic');
  for (let n = 1; n <= KEEP + 2; n++) {
    const prefix = day(n);
    const objects =
      n === 1
        ? [{ key: 'pinned-obj', sha256: '0'.repeat(64), bytes: 9 }]
        : n === 2
          ? [{ key: 'doomed-obj', sha256: '0'.repeat(64), bytes: 9 }]
          : [];
    await caseBucket.bucket.put(
      prefix + MANIFEST,
      JSON.stringify({ trigger: 'scheduled', tables: [], evidence: { objects } }),
    );
  }
  const trackedStore = {
    all: () => [{ key: 'pinned-obj' }, { key: 'doomed-obj' }],
    run: () => undefined,
  } as unknown as Store;
  const result = await applyRetention(
    trackedStore,
    caseBucket.bucket as unknown as R2Bucket,
    day(KEEP + 2),
    provenPrefix,
  );
  expect(result.deleted).toEqual([retiredPrefix]);
  expect(caseBucket.objects.has(provenPrefix + MANIFEST)).toBe(true);
  expect(caseBucket.objects.has(`${EVIDENCE_ROOT}pinned-obj`)).toBe(true);
  expect(caseBucket.objects.has(`${EVIDENCE_ROOT}doomed-obj`)).toBe(false);
});
