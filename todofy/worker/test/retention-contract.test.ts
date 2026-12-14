/**
 * expiredPrefixes against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean
 * exports, each backup it deletes must be one the contract lets it delete.
 */
import { expect, it } from 'vitest';
import { BACKUP_ROOT, expiredPrefixes, KEEP_RECENT, MANIFEST } from '../src/core/backup.ts';
import { cleanup, prefixBackups } from '../../../tools/backup-contract/cases.mts';

const entry = cleanup('todofy');

it('is registered with its real keep', () => {
  expect(entry).toMatchObject({ keep: KEEP_RECENT, pins_proven: false });
});

it('deletes only what the contract allows on every case', async () => {
  const wrong = await prefixBackups(entry, {
    root: BACKUP_ROOT,
    manifest: MANIFEST,
    run: async (bucket, current) => {
      const listed = await bucket.list({ prefix: BACKUP_ROOT, delimiter: '/' });
      const prefixes = [...listed.delimitedPrefixes];
      const complete = new Set<string>();
      for (const prefix of prefixes) {
        if (prefix < current && (await bucket.head(prefix + MANIFEST)) !== null) {
          complete.add(prefix);
        }
      }
      for (const prefix of expiredPrefixes(prefixes, complete, current)) {
        const objects = await bucket.list({ prefix });
        if (objects.objects.length > 0) {
          await bucket.delete(objects.objects.map((o) => o.key));
        }
      }
    },
  });
  expect(wrong).toEqual([]);
});
