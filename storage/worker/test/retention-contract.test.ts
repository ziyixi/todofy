/**
 * copyRetention, the VPS backups' second copy, against contracts/backup-retention-v1 (tools/backup-contract): on every
 * case Lean exports, each copy it deletes must be one the contract lets it delete. It runs after a copy completed (the
 * case's current copy, the newest). Its registry entry must state COPY_KEEP. Synthetic objects only.
 */
import { expect, it } from 'vitest';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';
import { MANIFEST } from '../src/drill.ts';
import { COPY_KEEP, COPY_ROOT, copyRetention, type CopyBucket } from '../src/vps-copy.ts';

const entry = cleanup('storage-vps-copy');

it('is registered with its real keep, as pinning', () => {
  expect(entry).toMatchObject({ keep: COPY_KEEP, pins_proven: true });
});

it('deletes only what the contract allows on every case', async () => {
  const wrong = await prefixBackups(entry, {
    root: `${COPY_ROOT}backups/`,
    manifest: MANIFEST,
    run: (bucket, _current, proven) => copyRetention(bucket as unknown as CopyBucket, proven?.slice(COPY_ROOT.length)),
  });
  expect(wrong).toEqual([]);
});
