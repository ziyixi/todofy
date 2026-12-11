/**
 * applyRetention against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each backup
 * it deletes after a scheduled job must be one the contract lets it delete. The evidence copies are not backups: the
 * cases' manifests name none and the store holds none. Its registry entry must state KEEP. Synthetic objects only.
 */
import { expect, it } from 'vitest';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { applyRetention, BACKUP_ROOT, KEEP, MANIFEST } from '../src/backup.ts';
import type { Store } from '../src/store.ts';

const entry = cleanup('watch');
const store = { all: () => [], run: () => undefined } as unknown as Store;

it('is registered with its real keep', () => {
  expect(entry).toMatchObject({ keep: KEEP, pins_proven: false });
});

it('deletes only what the contract allows on every case', async () => {
  const wrong = await prefixBackups(entry, {
    root: BACKUP_ROOT,
    manifest: MANIFEST,
    manifestBody: JSON.stringify({ trigger: 'scheduled', tables: [], evidence: { objects: [] } }),
    run: (bucket, current) => applyRetention(store, bucket as unknown as R2Bucket, current),
  });
  expect(wrong).toEqual([]);
});
