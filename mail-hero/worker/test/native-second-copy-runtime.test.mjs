// The newest snapshot's second copy (src/second-copy.ts) in workerd: the real coordinator, D1, both R2 buckets
// and a fake Storage BackupObjects (@ziyixi/backup-copy/testing) behind a real service binding with these props.
// The first copy lists the empty namespace once and creates every object file under objects/, then the snapshot's
// files, its manifest last; the next copies create only the new object files, by the last copy's manifest or, once
// that is gone from BACKUP_STORE, by one listing; nothing is copied while a snapshot runs, an Alarm with a due job runs
// the job and the next one the copy step, and a copy step makes no D1 query. The copied namespace restores through the
// Python restore tool. Synthetic mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT } from './runtime-harness.mjs';
import { copy, harness, hash, PROPS, seed, snapshot, state } from './second-copy-harness.mjs';
import { canonicalJSON } from '../src/backup.ts';
import { fileKey } from '../src/native-backup-format.ts';

const python = process.env.MAILHERO_TEST_PYTHON ? resolve(ROOT, '../..', process.env.MAILHERO_TEST_PYTHON) : 'python3';

const objectFiles = (files) => files.filter((file) => file.kind === 'object');
const otherKeys = (snap) =>
  snap.manifest.files.filter((file) => file.kind !== 'object').map((file) => snap.prefix + file.path);
const keysOf = (calls, method) => calls.filter((call) => call.method === method).map((call) => call.key);

/** The retention keeps one snapshot a UTC day, and the snapshots of a test have to share one: a test that starts in the
 * day's last minute waits for the next day. */
async function clearOfMidnight() {
  const left = 86_400_000 - (Date.now() % 86_400_000);
  if (left < 60_000) await delay(left);
}

test(
  'second copy: object files once under objects/, then the snapshot and its manifest; only new ones later; restorable',
  { timeout: 240000 },
  async () => {
    await clearOfMidnight();
    const h = await harness(),
      temporary = await mkdtemp(join(tmpdir(), 'mailhero-second-copy-restore-'));
    try {
      const first = await seed(h);
      const one = await snapshot(h);
      // The tick after it starts the copy's job, which calls nothing; a snapshot started then holds it: none of its ticks
      // makes a copy call (snapshot checks). It completes the same UTC day, so the retention removes the first, and the
      // job is left for the newer snapshot without a failure.
      const started = await h.call('/test/tick');
      assert.equal(started.copy.job.prefix, one.prefix);
      assert.deepEqual((await state(h)).calls, []);
      const two = await snapshot(h);
      assert.equal(await (await h.bucket('BACKUP_STORE')).head(one.prefix + 'manifest.json'), null);
      // A job due while the copy's step is due too (a deliver job for the synthetic event, delivered already): that Alarm
      // runs the job, a D1 read that finds nothing to send, and makes no copy call; the next one takes the copy's step,
      // which leaves the first snapshot's job for the second.
      const eventID = first[3].slice('payload/'.length, -'.json'.length);
      await h.call('/enqueue', { type: 'deliver', eventID });
      assert.equal((await h.call('/status')).pending, 1);
      const business = await h.call('/test/tick');
      assert.ok(business.d1_calls > 0, 'the due job ran');
      assert.equal((await h.call('/status')).pending, 0);
      assert.deepEqual((await state(h)).calls, [], 'no copy call in an Alarm with a due job');
      assert.deepEqual([business.copy.job.prefix, business.copy.job.steps], [one.prefix, 0]);
      const step = await h.call('/test/tick');
      assert.equal(step.d1_calls, 0, 'a copy step makes no D1 query');
      assert.deepEqual([step.copy.job.prefix, step.copy.job.steps], [two.prefix, 0]);
      const calls = await copy(h, two.prefix);
      // The empty namespace is listed once; object files first, under objects/, then the snapshot's files, the manifest last.
      assert.deepEqual(keysOf(calls, 'list'), ['objects/']);
      assert.deepEqual(keysOf(calls, 'stat'), []);
      const created = keysOf(calls, 'create');
      assert.equal(objectFiles(two.manifest.files).length, first.length);
      assert.deepEqual(
        created.slice(0, first.length).sort(),
        objectFiles(two.manifest.files)
          .map((file) => file.path)
          .sort(),
      );
      assert.deepEqual(created.slice(first.length), [...otherKeys(two), two.prefix + 'manifest.json']);
      let fake = await state(h);
      assert.ok(
        fake.calls.every((call) => JSON.stringify(call.props) === JSON.stringify(PROPS)),
        "every call carries the binding's props",
      );
      const backup = await h.bucket('BACKUP_STORE');
      for (const file of two.manifest.files) {
        const key = file.kind === 'object' ? file.path : two.prefix + file.path;
        const copied = Buffer.from(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer());
        assert.equal(hash(copied), file.sha256, key);
        assert.deepEqual(copied, Buffer.from(await (await backup.get(fileKey(two.prefix, file))).arrayBuffer()));
      }
      const status = await h.call('/ops/status');
      assert.equal(status.second_copy.status, 'ok');
      assert.equal(status.second_copy.code, null);

      // A new message and snapshot. The retention keeps one snapshot a UTC day, and here every one has the same day:
      // the last copy's manifest is put back, as yesterday's would still be there. Only the four new object files are
      // created, by that manifest: no listing, and no metadata read but the job's check of the last complete copy (its
      // manifest and at most three files it names, all there).
      const second = await seed(h);
      const three = await snapshot(h);
      await backup.put(two.prefix + 'manifest.json', two.bytes);
      const later = await copy(h, three.prefix);
      assert.deepEqual(keysOf(later, 'list'), []);
      assert.equal(keysOf(later, 'stat')[0], two.prefix + 'manifest.json');
      assert.ok(keysOf(later, 'stat').length <= 4, 'the check reads at most four files');
      const newPaths = objectFiles(three.manifest.files)
        .filter((file) => second.includes(file.object_key))
        .map((file) => file.path);
      assert.equal(newPaths.length, second.length);
      assert.deepEqual(
        keysOf(later, 'create').sort(),
        [...newPaths, ...otherKeys(three), three.prefix + 'manifest.json'].sort(),
      );
      assert.equal(keysOf(later, 'create').at(-1), three.prefix + 'manifest.json');

      // The last copy's manifest gone from BACKUP_STORE (the retention removed it): the next copy lists the namespace
      // once and still creates only the new object files.
      const third = await seed(h);
      const four = await snapshot(h);
      assert.equal(await backup.head(three.prefix + 'manifest.json'), null);
      const last = await copy(h, four.prefix);
      assert.deepEqual(keysOf(last, 'list'), ['objects/']);
      assert.equal(keysOf(last, 'create').filter((key) => key.startsWith('objects/')).length, third.length);
      fake = await state(h);
      assert.equal(
        fake.objects.filter((object) => object.key.startsWith('objects/')).length,
        first.length + second.length + third.length,
      );

      // What the namespace holds is the whole snapshot: a bundle assembled from it (its directory, and its object files
      // from objects/) with a receipt whose marker is the copied manifest's restores, paused.
      const bundle = join(temporary, 'download'),
        entries = [];
      await mkdir(bundle, { mode: 0o700 });
      const manifestBytes = Buffer.from(
        await (await h.storage(`/object?key=${encodeURIComponent(four.prefix + 'manifest.json')}`)).arrayBuffer(),
      );
      const manifest = JSON.parse(manifestBytes.toString('utf8'));
      for (const file of [...manifest.files, { path: 'manifest.json', kind: 'manifest' }]) {
        const key = file.kind === 'object' ? file.path : four.prefix + file.path;
        const bytes = Buffer.from(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer());
        const path = 'snapshot/' + file.path,
          destination = join(bundle, path);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        await writeFile(destination, bytes, { mode: 0o600 });
        entries.push({ key: four.prefix + file.path, path, bytes: bytes.length, sha256: hash(bytes) });
      }
      const marker = {
        version: 2,
        backup_id: manifest.backup_id,
        key: four.prefix + 'manifest.json',
        sha256: hash(manifestBytes),
        manifest_sha256: hash(manifestBytes),
        created_at: manifest.created_at,
        verified_at: manifest.created_at,
        size_bytes: entries.reduce((sum, entry) => sum + entry.bytes, 0),
        object_count: entries.length,
        proof: 'native_readback_verified',
      };
      const journal = Buffer.from(canonicalJSON({ version: 1, fetched_at: new Date().toISOString(), items: [] }));
      const journalPath = join(bundle, 'latest-deletions.json');
      await writeFile(journalPath, journal, { mode: 0o600 });
      const receipt = Buffer.from(
        canonicalJSON({
          version: 2,
          format: 'mailhero.native-download.v2',
          marker,
          objects: entries.sort((a, b) => a.key.localeCompare(b.key)),
          latest_deletions: { bytes: journal.length, sha256: hash(journal) },
        }),
      );
      await writeFile(join(bundle, 'receipt.json'), receipt, { mode: 0o600 });
      const recovered = JSON.parse(
        execFileSync(
          python,
          [
            join(ROOT, '../deploy/backup/native_backup.py'),
            'restore',
            '--bundle',
            bundle,
            '--receipt-sha256',
            hash(receipt),
            '--latest-deletions',
            journalPath,
            '--destination',
            join(temporary, 'restored'),
          ],
          { encoding: 'utf8' },
        ),
      );
      assert.equal(recovered.state, 'isolated_requires_reconciliation');
      assert.equal(recovered.activation_allowed, false);
    } finally {
      await h.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test(
  'second copy: without the binding nothing is copied and the status says not_configured',
  { timeout: 120000 },
  async () => {
    const h = await harness({ copies: false });
    try {
      await seed(h);
      await h.call('/backup/native/run', { version: 2, request_id: randomUUID() });
      let tick;
      for (let index = 0; index < 100 && tick?.phase !== 'complete'; index++) tick = await h.call('/test/tick');
      assert.equal(tick.phase, 'complete');
      tick = await h.call('/test/tick');
      assert.equal(tick.copy, null, 'no copy state without the binding');
      assert.equal((await h.call('/ops/status')).second_copy.status, 'not_configured');
    } finally {
      await h.close();
    }
  },
);
