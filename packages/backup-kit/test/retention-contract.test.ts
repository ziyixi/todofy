/**
 * applyRetention against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each backup
 * it deletes must be one the contract lets the kit delete. The kit pins the copy its newest passed restore drill proved
 * (runBackup passes the drill record's provenBackup), so it is judged by the pinned lists; its registry entry must state
 * BACKUP_KEEP and that it pins. Synthetic objects only.
 */
import { expect, it, vi } from 'vitest';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { applyRetention, BACKUP_KEEP } from '../src/index.ts';

const entry = cleanup('backup-kit');

it('is registered with its real keep, as pinning', () => {
  expect(entry).toMatchObject({ keep: BACKUP_KEEP, pins_proven: true });
});

it('deletes only what the contract allows on every case', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  const wrong = await prefixBackups(entry, {
    run: (bucket, current, proven) =>
      applyRetention(bucket as unknown as R2Bucket, current, BACKUP_KEEP, undefined, proven),
  });
  expect(wrong).toEqual([]);
});
