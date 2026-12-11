/**
 * applyRetention against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each backup
 * it deletes after a scheduled job must be one the contract lets it delete. Its registry entry must state KEEP.
 * Synthetic objects only.
 */
import { expect, it, vi } from 'vitest';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { applyRetention, BACKUP_ROOT, KEEP, MANIFEST } from '../src/backup-runner.ts';

const entry = cleanup('links');

it('is registered with its real keep', () => {
  expect(entry).toMatchObject({ keep: KEEP, pins_proven: false });
});

it('deletes only what the contract allows on every case', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const wrong = await prefixBackups(entry, {
    root: BACKUP_ROOT,
    manifest: MANIFEST,
    run: (bucket, current) => applyRetention(bucket as unknown as R2Bucket, current, false),
  });
  expect(wrong).toEqual([]);
});
