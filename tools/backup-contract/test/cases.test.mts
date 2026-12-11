// node --test tools/backup-contract/test/cases.test.mts. The judge has teeth: a cleanup that deletes every older copy,
// one that keeps one too few and one that deletes the proven copy it should pin all fail; keeping everything passes.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { type CaseBucket, type Cleanup, checkCases, cleanup, copyPrefix, prefixBackups } from '../cases.mts';

const kit = cleanup('backup-kit');
const plain: Cleanup = { ...kit, keep: 7, pins_proven: false };

/** Keeps `current`, the newest `keep` - 1 complete older prefixes and `pinned`; deletes every other. */
async function keepNewest(bucket: CaseBucket['bucket'], current: string, keep: number, pinned?: string) {
  const { objects } = await bucket.list({ prefix: 'backups/' });
  const prefixes = [...new Set(objects.map(({ key }) => key.slice(0, key.indexOf('/', 8) + 1)))].filter(
    (p) => p < current,
  );
  const complete = prefixes.filter((p) => objects.some(({ key }) => key === `${p}manifest.json`));
  const kept = new Set([
    current,
    ...complete
      .sort()
      .reverse()
      .slice(0, keep - 1),
    ...(pinned ? [pinned] : []),
  ]);
  await bucket.delete(objects.filter(({ key }) => !kept.has(key.slice(0, key.indexOf('/', 8) + 1))).map((o) => o.key));
}

test('lays copies out by job start and names the registered cleanups', () => {
  assert.equal(copyPrefix({ id: 3, day: 1, seq: 1, complete: true, proven: false }), 'backups/2026-01-02T062300Z/');
  assert.throws(() => cleanup('nothing'), /not in implementations\.json/);
});

test('passes a cleanup that keeps what the contract asks and fails each broken one', async () => {
  assert.deepEqual(await checkCases(plain, () => Promise.resolve([])), []);
  assert.deepEqual(await prefixBackups(plain, { run: (bucket, current) => keepNewest(bucket, current, 7) }), []);
  assert.notDeepEqual(await prefixBackups(plain, { run: (bucket, current) => keepNewest(bucket, current, 6) }), []);
  assert.notDeepEqual(await checkCases(plain, (scene) => Promise.resolve(scene.copies.slice(1).map((c) => c.id))), []);
  const pinning: Cleanup = { ...plain, pins_proven: true };
  assert.deepEqual(
    await prefixBackups(pinning, { run: (bucket, current, proven) => keepNewest(bucket, current, 7, proven) }),
    [],
  );
  assert.notDeepEqual(await prefixBackups(pinning, { run: (bucket, current) => keepNewest(bucket, current, 7) }), []);
});
