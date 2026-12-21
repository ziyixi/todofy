// plan, the second copy's rolling retention (second-copy.ts), against contracts/backup-retention-v1
// (tools/backup-contract): on every case Lean exports, each snapshot it would retire must be one the contract lets it
// delete. A snapshot's name is its day and a random id, so the ids here are random too: a name never orders two
// snapshots of one day. Synthetic keys only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { checkCases, cleanup, copyTime } from '../../../tools/backup-contract/cases.mts';
import { KEEP_SNAPSHOTS, plan } from '../src/native/second-copy.ts';

const entry = cleanup('mail-hero-copy');
const prefix = (copy) => {
  const hash = createHash('sha256')
    .update(`synthetic-${String(copy.id)}`)
    .digest('hex');
  const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  return `snapshots-v2/${copyTime(copy).toISOString().slice(0, 10)}/${id}/`;
};
const listed = (key) => ({ key, revision: 'r1', size_bytes: 1, content_hash: '0'.repeat(64) });

test('is registered with its real keep', () => {
  assert.equal(entry.keep, KEEP_SNAPSHOTS);
  assert.equal(entry.pins_proven, true);
});

test('would retire only what the contract allows on every case', async () => {
  const wrong = await checkCases(entry, (scene) => {
    const files = scene.copies.flatMap((copy) => [
      listed(`${prefix(copy)}control.json`),
      ...(copy.complete ? [listed(`${prefix(copy)}manifest.json`)] : []),
    ]);
    const pinned = scene.proven === null ? null : prefix(scene.proven);
    const retired = new Set(
      plan(files, pinned).retired.map((file) => file.key.slice(0, file.key.lastIndexOf('/') + 1)),
    );
    return Promise.resolve(scene.copies.filter((copy) => retired.has(prefix(copy))).map((copy) => copy.id));
  });
  assert.deepEqual(wrong, []);
});
