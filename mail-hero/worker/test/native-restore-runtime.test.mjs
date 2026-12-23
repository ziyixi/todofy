// A new account's restore from the second copy (src/native-restore.ts) in workerd: one account's coordinator, D1 and
// buckets are filled, snapshotted and copied to a fake Storage; another, empty one gets that namespace and nothing else.
// It holds everything until the newest snapshot is back whole, with the job that waited and nothing sent, waits for a
// Storage that is not connected yet, goes on after a failed step, and then takes its own snapshots beside the old ones.
// A store that is not empty stays as it is. Synthetic mail only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { pagesInOrder } from '../src/native-restore.ts';
import { copy, harness, hash, seed, snapshot, state } from './second-copy-harness.mjs';

const TIMEOUT = { timeout: 240_000 };

/** Runs `use` with an account and closes it. */
async function withAccount(options, use) {
  const h = await harness(options);
  try {
    return await use(h);
  } finally {
    await h.close();
  }
}

/** What Dropbox holds, by key. */
async function namespaceOf(h) {
  const { objects } = await state(h);
  const files = new Map();
  for (const { key } of objects)
    files.set(key, Buffer.from(await (await h.storage(`/object?key=${encodeURIComponent(key)}`)).arrayBuffer()));
  return files;
}

/** Every row by table; settings without the snapshot's own mark. */
async function rowsOf(h) {
  const { results } = await h.db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'")
    .all();
  const tables = {};
  for (const { name } of results)
    tables[name] = (await h.db.prepare(`SELECT * FROM ${name}`).all()).results.map(
      ({ last_backup_at: _, ...row }) => row,
    );
  return tables;
}

/** Every mail file: its bytes and the metadata the bucket holds it with. */
async function filesOf(h) {
  const bucket = await h.bucket('MAIL_STORE');
  const files = {};
  for (const { key } of (await bucket.list()).objects) {
    const object = await bucket.get(key);
    const { httpMetadata, customMetadata } = object;
    files[key] = { sha256: hash(Buffer.from(await object.arrayBuffer())), httpMetadata, customMetadata };
  }
  return files;
}

/** Ticks until the restore stands still with `code`, or, for null, until it is over. */
async function restoreUntil(h, code = null) {
  for (let index = 0; index < 100; index++) {
    const { restore } = await h.call('/test/tick');
    if (code === null ? restore.phase === 'done' : restore.code === code) return restore;
  }
  assert.fail(`the restore did not come to ${code ?? 'its end'}`);
}

/** An account's life: two messages, one of them delivered, and a mail whose file never arrived; copied to Dropbox. */
let lived;
const life = () =>
  (lived ??= withAccount({}, async (h) => {
    await seed(h);
    const keys = await seed(h);
    const waiting = keys[3].slice('payload/'.length, -'.json'.length);
    await h.db.prepare("UPDATE deliveries SET state='pending' WHERE event_id=?").bind(waiting).run();
    await h.db.prepare("INSERT INTO maintenance(id,value) VALUES('raw_reconcile_cursor','of a lost bucket')").run();
    // Its job comes round again later.
    await h.call('/enqueue', { type: 'parse', key: `raw/${randomUUID()}.eml` });
    assert.ok((await h.call('/test/tick')).d1_calls > 0);
    const { prefix, manifest } = await snapshot(h);
    await copy(h, prefix);
    return { prefix, manifest, keys, rows: await rowsOf(h), mail: await filesOf(h), files: await namespaceOf(h) };
  }));

test(
  'restore: an empty account gets the newest snapshot back, holds until then and sends nothing',
  TIMEOUT,
  async () => {
    const { prefix, rows, mail, files } = await life();
    await withAccount({ files }, async (h) => {
      // Before Dropbox is connected nobody knows whether there is mail to come back: none is taken.
      await h.call('/test/refuse', 'NOT_CONFIGURED');
      await restoreUntil(h, 'storage_not_connected');
      const refused = await h.dispatch('/enqueue', { method: 'POST', body: '{"type":"parse","key":"raw/x.eml"}' });
      assert.deepEqual([refused.status, await refused.json()], [503, { error: { code: 'restore_running' } }]);
      assert.equal((await h.call('/status')).restoring, true);
      assert.deepEqual((await h.call('/ops/status')).restore, {
        holds: true,
        code: 'storage_not_connected',
        missing: 0,
      });

      // A read that fails is taken again.
      await h.call('/test/refuse', null);
      await h.storage('/fault', { method: 'POST', body: '{"get":1}' });
      await restoreUntil(h, 'storage_error');
      // Drop the object after files and the first batch of rows exist. The new instance must resume the saved
      // cursor rather than considering this an existing account and opening it too early.
      let progress = await h.call('/test/tick');
      for (let i = 0; i < 10 && progress.restore.phase === 'files'; i++) progress = await h.call('/test/tick');
      assert.equal(progress.restore.phase, 'rows');
      progress = await h.call('/test/tick');
      assert.equal(progress.restore.phase, 'rows');
      assert.ok(progress.restore.at > 0);
      await h.dispatch('/test/restart').catch(() => undefined);
      assert.equal((await h.call('/status')).restoring, true);
      const over = await restoreUntil(h);
      assert.deepEqual([over.prefix, over.missing, over.errors], [prefix, 0, 0]);

      assert.deepEqual(await filesOf(h), mail);
      // Where the lost account's repair pass was in its bucket says nothing about this one.
      const maintenance = rows.maintenance.filter(({ id }) => id !== 'raw_reconcile_cursor');
      assert.deepEqual(await rowsOf(h), { ...rows, maintenance });
      const status = await h.call('/status');
      assert.deepEqual([status.restoring, status.pending, status.failed], [false, 1, 0]);
      assert.equal(
        (await state(h)).calls.some(({ method }) => method === 'create'),
        false,
      );

      // It is an account like any other now, and the namespace has the old mail files already.
      while ((await h.call('/test/tick')).d1_calls > 0);
      const added = await seed(h);
      const next = await snapshot(h);
      assert.ok(next.manifest.cut_seq >= (await life()).manifest.cut_seq);
      const created = (await copy(h, next.prefix)).filter(({ method }) => method === 'create').map(({ key }) => key);
      assert.equal(created.filter((key) => key.startsWith('objects/')).length, added.length);
    });
  },
);

test(
  'restore: a mail file that Dropbox lost or holds damaged is counted, and all else comes back',
  TIMEOUT,
  async () => {
    const { manifest, rows, mail, files } = await life();
    const [lost, damaged] = manifest.files.filter(({ kind }) => kind === 'object');
    const left = new Map(files);
    left.delete(lost.path);
    left.set(damaged.path, Buffer.alloc(damaged.bytes, 'x'));
    await withAccount({ files: left }, async (h) => {
      assert.equal((await restoreUntil(h)).missing, 2);
      const { [lost.object_key]: _lost, [damaged.object_key]: _damaged, ...rest } = mail;
      assert.deepEqual(await filesOf(h), rest);
      assert.deepEqual((await rowsOf(h)).messages, rows.messages);
      assert.equal((await h.call('/ops/status')).restore.missing, 2);
    });
  },
);

test(
  'restore: R2 refuses a write before reading its stream, then accepts the same file',
  { timeout: 30_000 },
  async () => {
    const { files, mail } = await life();
    await withAccount({ files, rejectFirstPut: true }, async (h) => {
      const blocked = await restoreUntil(h, 'file_not_stored');
      assert.deepEqual([blocked.phase, blocked.at, blocked.missing], ['files', 0, 0]);
      assert.deepEqual((await rowsOf(h)).messages, []);
      assert.equal((await restoreUntil(h)).missing, 0);
      assert.deepEqual(await filesOf(h), mail);
    });
  },
);

test('restore: existing mail stays untouched and a confirmed empty namespace takes new mail', TIMEOUT, async () => {
  const { files } = await life();
  await withAccount({ files }, async (h) => {
    await seed(h);
    const [rows, mail] = [await rowsOf(h), await filesOf(h)];
    assert.equal((await restoreUntil(h)).prefix, null);
    assert.deepEqual([await rowsOf(h), await filesOf(h)], [rows, mail]);
  });
  await withAccount({ files: new Map() }, async (h) => {
    assert.equal((await restoreUntil(h)).prefix, null);
    assert.deepEqual((await rowsOf(h)).messages, []);
    await h.call('/enqueue', { type: 'deliver', eventID: randomUUID() });
  });
});

test('restore: before the binding exists a fresh coordinator accepts work as before', TIMEOUT, async () => {
  await withAccount({ copies: false }, async (h) => {
    assert.equal((await h.call('/status')).restoring, false);
    await h.call('/enqueue', { type: 'deliver', eventID: randomUUID() });
    assert.equal((await h.call('/status')).pending, 1);
  });
});

test('restore: a file alone makes the account nonempty and cannot be overwritten', TIMEOUT, async () => {
  const { files } = await life();
  await withAccount({ files }, async (h) => {
    const bucket = await h.bucket('MAIL_STORE');
    await bucket.put('raw/already-here.eml', 'local fixture');
    assert.equal((await restoreUntil(h)).prefix, null);
    assert.equal(await (await bucket.get('raw/already-here.eml')).text(), 'local fixture');
    assert.deepEqual((await rowsOf(h)).messages, []);
  });
});

test(
  'restore: denied access is not an empty namespace, and the same account recovers when access returns',
  TIMEOUT,
  async () => {
    const { files, mail } = await life();
    await withAccount({ files }, async (h) => {
      await h.call('/test/refuse', 'CALLER_NOT_ALLOWED');
      const waiting = await restoreUntil(h, 'caller_not_allowed');
      assert.equal(waiting.phase, 'look');
      const blocked = await h.dispatch('/mutation/begin', { method: 'POST', body: '{}' });
      assert.equal(blocked.status, 503);
      assert.equal((await h.call('/status')).restoring, true);
      assert.deepEqual((await rowsOf(h)).messages, []);
      await h.call('/test/refuse', null);
      assert.equal((await restoreUntil(h)).missing, 0);
      assert.deepEqual(await filesOf(h), mail);
    });
  },
);

test('restore: a release that lacks a migration of the snapshot waits for the one that has it', TIMEOUT, async () => {
  const migrations = async (h, names) => {
    await h.db.prepare('CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY, name TEXT)').run();
    for (const name of names) await h.db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(name).run();
  };
  const files = await withAccount({}, async (h) => {
    await seed(h);
    await migrations(h, ['one', 'two']);
    await copy(h, (await snapshot(h)).prefix);
    return namespaceOf(h);
  });
  await withAccount({ files }, async (h) => {
    await migrations(h, ['one']);
    await restoreUntil(h, 'schema_newer');
    assert.deepEqual((await rowsOf(h)).messages, []);
    await migrations(h, ['two']);
    await restoreUntil(h);
    assert.equal((await rowsOf(h)).messages.length, 1);
  });
});

test('restore: a release without the binding gives a copy up that cannot be read', TIMEOUT, async () => {
  const { prefix, files } = await life();
  const left = new Map([...files, [`${prefix}database/messages/0.json`, Buffer.from('damaged')]]);
  await withAccount({ files: left }, async (h) => {
    await restoreUntil(h, 'file_invalid');
    assert.equal((await h.call('/status')).restoring, true);
    await h.dispatch('/test/unbind').catch(() => undefined);
    assert.equal((await h.call('/status')).restoring, false);
    await h.call('/enqueue', { type: 'deliver', eventID: randomUUID() });
  });
});

test('restore: every table has its place in the order, and settings come last', TIMEOUT, async () => {
  const { manifest } = await life();
  const paths = pagesInOrder(
    [...manifest.files.filter(({ kind }) => kind === 'database'), { path: 'database/a_later_table/0.json' }].reverse(),
  ).map(({ path }) => path.split('/')[1]);
  assert.deepEqual(paths.slice(-2), ['a_later_table', 'app_settings']);
  const before = (first, second) => assert.ok(paths.indexOf(first) < paths.indexOf(second), `${first}, ${second}`);
  before('webhook_endpoints', 'endpoint_revisions');
  before('endpoint_revisions', 'deliveries');
  before('messages', 'deliveries');
  before('deliveries', 'delivery_attempts');
  assert.equal(paths.includes('app_counters'), false);
});
