/**
 * applyRetention against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each backup
 * it deletes after a scheduled job must be one the contract lets it delete. Its registry entry must state BACKUP_KEEP.
 * Synthetic objects only.
 */
import { BACKUP_KEEP } from '@ziyixi/backup-kit';
import { expect, it, vi } from 'vitest';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { applyRetention, BACKUP_ROOT, MANIFEST, TRIGGER } from '../src/backup.ts';

const entry = cleanup('mailsort');

it('is registered with its real keep, as pinning', () => {
  expect(entry).toMatchObject({ keep: BACKUP_KEEP, pins_proven: true });
});

it('deletes only what the contract allows on every case', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const wrong = await prefixBackups(entry, {
    root: BACKUP_ROOT,
    manifest: MANIFEST,
    metadata: { [TRIGGER]: 'scheduled' },
    run: (bucket, current, proven) => applyRetention(bucket as unknown as R2Bucket, current, 'scheduled', proven),
  });
  expect(wrong).toEqual([]);
});
