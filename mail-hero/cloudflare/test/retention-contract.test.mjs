// retainedBackupKeys, as the native snapshot rotation uses it (native-backup-artifacts.ts: every verified snapshot it
// does not retain, the current one aside, is deleted), against contracts/backup-retention-v1 (tools/backup-contract):
// on every case Lean exports, each snapshot it would delete must be one the contract lets it delete. Only verified
// snapshots are rotated, so a case's incomplete copies are never candidates. Synthetic keys only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkCases, cleanup, copyTime } from '../../../tools/backup-contract/cases.mts';
import { retainedBackupKeys } from '../src/native/backup-retention.ts';

const entry = cleanup('mail-hero');
const snapshot = (copy) =>
  `snapshots-v2/${copyTime(copy).toISOString().slice(0, 10)}/00000000-0000-4000-8000-${String(copy.id).padStart(12, '0')}/manifest.json`;

test('is registered with its seven days', () => {
  assert.equal(entry.keep, 7);
  assert.equal(entry.by_day, true);
  assert.equal(entry.pins_proven, false);
});

test('would delete only what the contract allows on every case', async () => {
  const wrong = await checkCases(entry, (scene) => {
    const verified = scene.copies
      .filter((copy) => copy.complete)
      .map((copy) => ({
        key: snapshot(copy),
        uploaded: copyTime(copy),
        customMetadata: { manifest_sha256: 'a'.repeat(64), trigger: 'scheduled' },
      }));
    const retained = retainedBackupKeys(verified);
    retained.add(snapshot(scene.current));
    return Promise.resolve(
      scene.copies.filter((copy) => copy.complete && !retained.has(snapshot(copy))).map((c) => c.id),
    );
  });
  assert.deepEqual(wrong, []);
});
