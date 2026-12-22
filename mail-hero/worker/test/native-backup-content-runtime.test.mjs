// Snapshots that share the mail files' bytes (src/native-backup-content.ts), in workerd: the real coordinator, D1 and
// both buckets, and the owner's restore tool, which downloads each snapshot through the backup API and restores it.
// Proven here: a snapshot writes only bytes the bucket does not hold, every snapshot restores to the bytes of its own
// day, one the release before this layout wrote is left as it is and restores too, the cleanup deletes only bytes no
// kept snapshot names, and damaged or lost bytes are written again. Synthetic mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BACKUP_TOKEN, download, restore, restoredFiles } from './native-backup-restore.mjs';
import { advance, harness, hash, seed, snapshotOf } from './native-backup-runner-harness.mjs';
import { canonicalJSON } from '../src/backup.ts';
import { contentKey } from '../src/native-backup-format.ts';

const DAY = 86_400_000;
const complete = (h) => advance(h, (value) => value.native.phase === 'complete');
/** Runs one more snapshot to its end; answers its backup ID. */
async function snapshot(h) {
  await h.call('/backup/native/run', { version: 2, request_id: crypto.randomUUID() });
  return (await complete(h)).backup_id;
}
/** What the backup bucket holds under a prefix, by key: a version changes with every write. */
async function held(h, prefix) {
  const { objects } = await (await h.bucket('BACKUP_STORE')).list({ prefix });
  return new Map(objects.map((object) => [object.key, object.version]));
}
const mailFiles = ({ manifest }) => manifest.files.filter((file) => file.kind === 'object');
const contentOf = (snap) => new Set(mailFiles(snap).map((file) => contentKey(file.sha256)));

/** The bytes the mail store holds now for these messages, by key. */
async function stored(h, ...messages) {
  const bucket = await h.bucket('MAIL_STORE'),
    files = new Map();
  for (const { rawKey, parsedKey, attachmentKey, payloadKey } of messages)
    for (const key of [rawKey, parsedKey, attachmentKey, payloadKey])
      files.set(key, Buffer.from(await (await bucket.get(key)).arrayBuffer()));
  return files;
}
/** Downloads the snapshot, restores it and compares every file with `expected`: the same keys, the same bytes. */
async function restores(h, temporary, backupID, expected) {
  const bundle = join(temporary, crypto.randomUUID()),
    destination = join(temporary, crypto.randomUUID());
  const { receipt_sha256 } = await download(h, backupID, bundle);
  const state = await restore(bundle, receipt_sha256, destination);
  assert.equal(state.state, 'isolated_requires_reconciliation');
  assert.equal(state.activation_allowed, false);
  const files = await restoredFiles(destination);
  assert.deepEqual([...files.keys()].sort(), [...expected.keys()].sort());
  for (const [key, bytes] of expected) assert.deepEqual(files.get(key).body, bytes, key);
}

/** Rewrites a finished snapshot as the release before `content/` wrote it, some days ago: each mail file under the
 * snapshot's own prefix, no file marked shared, and nothing under `content/`. */
async function selfContained(h, backupID, days) {
  const bucket = await h.bucket('BACKUP_STORE'),
    { marker, prefix, manifest, keyOf } = await snapshotOf(h, backupID);
  const created = new Date(Date.parse(marker.created_at) - days * DAY).toISOString(),
    old = `snapshots-v2/${created.slice(0, 10)}/${backupID}/`,
    files = [];
  const put = async (path, body, more = {}) => {
    const sha256 = hash(body);
    await bucket.put(old + path, body, { customMetadata: { backup_id: backupID, sha256, ...more } });
    return { bytes: body.length, sha256 };
  };
  for (const file of manifest.files) {
    const { path, kind, object_key } = file;
    let body = Buffer.from(await (await bucket.get(keyOf(file))).arrayBuffer());
    if (kind === 'source_manifest')
      body = Buffer.from(canonicalJSON({ ...JSON.parse(body.toString('utf8')), created_at: created }));
    files.push({ path, kind, object_key, ...(await put(path, body)) });
  }
  const source = files.find((file) => file.kind === 'source_manifest').sha256;
  const body = Buffer.from(canonicalJSON({ ...manifest, created_at: created, source_manifest_sha256: source, files }));
  const { sha256 } = await put('manifest.json', body, { manifest_sha256: hash(body) });
  const size_bytes = files.reduce((sum, file) => sum + file.bytes, body.length);
  const receipt = {
    ...marker,
    key: `${old}manifest.json`,
    sha256,
    manifest_sha256: sha256,
    created_at: created,
    size_bytes,
  };
  const { version: _, ...fields } = receipt;
  await bucket.put(`verified-v2/${backupID}.json`, JSON.stringify(receipt), {
    customMetadata: Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, String(value)])),
  });
  await bucket.delete([...(await held(h, prefix)).keys(), ...(await held(h, 'content/')).keys()]);
  return old;
}

test(
  'snapshots share equal bytes, each restores whole, an older self-contained one too, and only unnamed bytes go',
  { timeout: 240000 },
  async () => {
    const h = await harness(),
      temporary = await mkdtemp(join(tmpdir(), 'mailhero-content-'));
    try {
      const one = await seed(h, { rawSize: 3000 }),
        ofOne = await stored(h, one);
      const old = (await complete(h)).backup_id,
        oldPrefix = await selfContained(h, old, 3),
        oldFiles = await held(h, oldPrefix);
      assert.equal((await held(h, 'content/')).size, 0);

      // The first snapshot of this layout beside the old one. The two messages' attachments have the same bytes.
      const two = await seed(h, { rawSize: 4000 }),
        ofBoth = await stored(h, one, two);
      const first = await snapshotOf(h, await snapshot(h));
      assert.equal(mailFiles(first).length, 8);
      assert.ok(mailFiles(first).every((file) => file.shared === true));
      assert.equal((await held(h, `${first.prefix}objects/`)).size, 0);
      const content = await held(h, 'content/');
      assert.equal(content.size, 7, 'equal bytes are kept once');
      assert.deepEqual(new Set(content.keys()), contentOf(first));
      await restores(h, temporary, first.manifest.backup_id, ofBoth);

      // Nothing new: the next one writes no mail file, and restores all of them. It is the day's newest snapshot, so the
      // rotation deletes the first, whose bytes it names too.
      const second = await snapshotOf(h, await snapshot(h));
      assert.equal((await held(h, first.prefix)).size, 0);
      assert.deepEqual(await held(h, 'content/'), content);
      assert.equal(second.marker.object_count, second.manifest.files.length + 1);
      assert.ok(second.marker.size_bytes > 7000, 'a snapshot still counts every file it names');
      await restores(h, temporary, second.manifest.backup_id, ofBoth);

      // The first message is gone: its bytes stay while a kept snapshot names them, and go with the last one that does.
      // The attachment's bytes stay for the second message.
      for (const table of ['deliveries', 'messages'])
        await h.db
          .prepare(`DELETE FROM ${table} WHERE ${table === 'messages' ? 'id' : 'message_id'}=?`)
          .bind(one.id)
          .run();
      await (await h.bucket('MAIL_STORE')).delete([...ofOne.keys()]);
      const third = await snapshotOf(h, await snapshot(h));
      assert.deepEqual(new Set((await held(h, 'content/')).keys()), contentOf(third));
      assert.equal(contentOf(third).size, 4);
      await restores(h, temporary, third.manifest.backup_id, await stored(h, two));

      // The snapshot of the release before is as it was, byte for byte, and still brings the first message back.
      assert.deepEqual(await held(h, oldPrefix), oldFiles);
      await restores(h, temporary, old, ofOne);
    } finally {
      await h.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test('damaged or lost bytes are found and written again by the next snapshot', { timeout: 120000 }, async () => {
  const h = await harness(),
    temporary = await mkdtemp(join(tmpdir(), 'mailhero-content-'));
  try {
    const mail = await seed(h),
      expected = await stored(h, mail),
      bucket = await h.bucket('BACKUP_STORE');
    const first = (await complete(h)).backup_id;
    const [raw, payload] = [mail.raw, mail.payload].map((bytes) => contentKey(hash(bytes)));
    await bucket.put(raw, Buffer.alloc(mail.raw.length, 0x62), { customMetadata: { sha256: hash(mail.raw) } });
    await bucket.delete(payload);
    await assert.rejects(download(h, first, join(temporary, 'damaged')), /object_sha256_mismatch|api_http_404/);
    const second = await snapshot(h);
    assert.deepEqual(Buffer.from(await (await bucket.get(raw)).arrayBuffer()), mail.raw);
    await restores(h, temporary, second, expected);
  } finally {
    await h.close();
    await rm(temporary, { recursive: true, force: true });
  }
});

test(
  'a run that fails on a mail file leaves no snapshot; the next one uses what it wrote',
  { timeout: 120000 },
  async () => {
    const h = await harness(),
      temporary = await mkdtemp(join(tmpdir(), 'mailhero-content-'));
    try {
      const expected = await stored(h, await seed(h));
      await h.call('/test/fault', 'corrupt_content');
      const failed = await advance(h, (value) => value.native.phase === 'cleanup');
      assert.equal(failed.native.error, 'native_backup_readback_failed');
      assert.equal((await h.call('/test/tick')).native.phase, 'failed');
      assert.deepEqual([...(await held(h, 'verified-v2/')), ...(await held(h, 'snapshots-v2/'))], []);
      const left = await held(h, 'content/');
      assert.ok(left.size > 0);
      const next = await snapshot(h),
        content = await held(h, 'content/');
      for (const [key, version] of left) assert.equal(content.get(key), version, 'not written again');
      assert.deepEqual(new Set(content.keys()), contentOf(await snapshotOf(h, next)));
      await restores(h, temporary, next, expected);
    } finally {
      await h.close();
      await rm(temporary, { recursive: true, force: true });
    }
  },
);

test('the cleanup deletes nothing while a verified snapshot cannot be read', { timeout: 120000 }, async () => {
  const h = await harness();
  try {
    await seed(h);
    const bucket = await h.bucket('BACKUP_STORE'),
      { marker } = await snapshotOf(h, (await complete(h)).backup_id);
    const unnamed = contentKey(hash('synthetic bytes no snapshot names')),
      id = crypto.randomUUID(),
      lost = `verified-v2/${id}.json`;
    await bucket.put(unnamed, 'synthetic bytes no snapshot names');
    const { version: _, ...fields } = { ...marker, backup_id: id, key: `snapshots-v2/2026-01-01/${id}/manifest.json` };
    await bucket.put(lost, '{}', {
      customMetadata: Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, String(value)])),
    });
    await snapshot(h);
    assert.ok(await bucket.head(unnamed), 'the lost snapshot may name it');
    await bucket.delete(lost);
    const last = await snapshotOf(h, await snapshot(h));
    assert.deepEqual(new Set((await held(h, 'content/')).keys()), contentOf(last));
  } finally {
    await h.close();
  }
});

test(
  'the backup API lists shared files after the own ones, and serves them by their content key',
  { timeout: 120000 },
  async () => {
    const h = await harness();
    try {
      const mail = await seed(h),
        id = (await complete(h)).backup_id;
      const api = (path, token = BACKUP_TOKEN) =>
        fetch(`${h.origin}/api/internal/backup/artifacts/${path}`, { headers: { Authorization: `Bearer ${token}` } });
      const list = `list-v2-objects?backup_id=${id}`,
        own = await (await api(list)).json();
      assert.ok(own.objects.every((item) => item.key.startsWith('snapshots-v2/') && item.path === undefined));
      assert.deepEqual([own.cursor, own.complete], ['shared:0', false]);
      const shared = await (await api(`${list}&cursor=${own.cursor}`)).json();
      assert.deepEqual([shared.objects.length, shared.cursor, shared.complete], [4, null, true]);
      assert.deepEqual(
        shared.objects.find((item) => item.path === `objects/${hash(mail.rawKey)}.bin`),
        {
          key: contentKey(hash(mail.raw)),
          path: `objects/${hash(mail.rawKey)}.bin`,
          size: mail.raw.length,
          customMetadata: { backup_id: id, sha256: hash(mail.raw) },
        },
      );
      const file = await api(`object?key=${encodeURIComponent(contentKey(hash(mail.raw)))}`);
      assert.equal(file.headers.get('X-Content-SHA256'), hash(mail.raw));
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), mail.raw);
      for (const cursor of ['shared:', 'shared:x', 'shared:-1', 'shared:1.5'])
        assert.equal((await api(`${list}&cursor=${cursor}`)).status, 400, cursor);
      assert.equal((await api('object?key=content%2F..%2Fverified-v2')).status, 400);
      assert.equal((await api(list, 'x'.repeat(40))).status, 401);
    } finally {
      await h.close();
    }
  },
);
