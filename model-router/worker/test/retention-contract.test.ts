/**
 * planDailyPrune against contracts/backup-retention-v1 (tools/backup-contract): on every case Lean exports, each daily
 * copy it would delete must be one the contract lets it delete. The prune runs once the day's copy completed (current
 * null). A daily copy is named by its date alone, so a case's copy `id` (which orders the copies) is the copy `id` days
 * after 2026-01-01. The registry entry must state DAILY_KEEP. Synthetic prefixes only.
 */
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { CaseBucket, checkCases, cleanup } from '../../../tools/backup-contract/cases.mts';
import { DAILY_KEEP, DAILY_ROOT, planDailyPrune } from '../src/backup.ts';

const entry = cleanup('model-router');
const daily = (id: number) =>
  `${DAILY_ROOT}${new Date(Date.UTC(2026, 0, 1) + id * 86_400_000).toISOString().slice(0, 10)}/`;

test('is registered with its real keep', () => {
  assert.equal(entry.keep, DAILY_KEEP);
  assert.equal(entry.pins_proven, false);
});

test('would delete only what the contract allows on every case', async () => {
  const wrong = await checkCases(entry, async (scene) => {
    const store = new CaseBucket();
    for (const copy of scene.copies) {
      await store.bucket.put(`${daily(copy.id)}requests/00000.ndjson.gz`, '');
      if (copy.complete) await store.bucket.put(`${daily(copy.id)}complete.json`, '{}');
    }
    const doomed = new Set(await planDailyPrune(store.bucket as unknown as R2Bucket, null));
    return scene.copies.filter((copy) => doomed.has(daily(copy.id))).map((copy) => copy.id);
  });
  assert.deepEqual(wrong, []);
});
