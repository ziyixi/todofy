import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARCHIVE_BATCH,
  JOURNAL_READS,
  archiveDeletions,
  archivePage,
  hasArchive,
  journalPage,
  oldDeletions,
} from '../src/native/deletion-journal.ts';

/** An R2 bucket of JSON objects: listings in key order, at most 1,000 a page, and the calls it answered. */
function memoryStore() {
  const objects = new Map(),
    calls = { get: 0, list: 0 };
  return {
    objects,
    calls,
    async list({ prefix, limit, cursor, startAfter }) {
      calls.list++;
      const after = cursor ?? startAfter ?? '';
      const keys = [...objects.keys()].filter((key) => key.startsWith(prefix) && key > after).sort();
      const page = keys.slice(0, limit);
      return {
        objects: page.map((key) => ({ key, customMetadata: objects.get(key).customMetadata ?? {} })),
        ...(keys.length > page.length ? { truncated: true, cursor: page.at(-1) } : { truncated: false }),
      };
    },
    async get(key) {
      calls.get++;
      const object = objects.get(key);
      return object ? { size: object.body.length, json: async () => JSON.parse(object.body) } : null;
    },
    async put(key, body, options = {}) {
      objects.set(key, { body, customMetadata: options.customMetadata });
    },
    async delete(keys) {
      assert.ok(keys.length <= 1000);
      for (const key of keys) objects.delete(key);
    },
  };
}
const idOf = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
async function record(store, n, deleted_at, metadata = true) {
  const entry = { id: idOf(n), scope: 'content', deleted_at };
  await store.put(`deletion-journal/${entry.id}/content.json`, JSON.stringify(entry), {
    ...(metadata ? { customMetadata: { deleted_at } } : {}),
  });
  return entry;
}
async function readAll(store) {
  const items = [];
  let short = false,
    pages = 0;
  for (let done = false; !done; pages++) {
    assert.ok(pages < 200, 'the journal pages must advance');
    const page = await journalPage(store, items.at(-1), short);
    assert.ok(page.reads <= JOURNAL_READS, 'a page stays inside one step');
    items.push(...page.items);
    short = page.reads > 0;
    done = page.done;
  }
  return { items, pages };
}

test('entries with their time as metadata are read from the listing alone', async () => {
  const store = memoryStore(),
    entries = [];
  for (let n = 0; n < 2500; n++) entries.push(await record(store, n, '2026-12-01T00:00:00.000Z'));
  const { items, pages } = await readAll(store);
  assert.deepEqual(items, entries);
  assert.equal(pages, 3);
  assert.equal(store.calls.get, 0);
});

test('older entries are read one by one, each once, a bounded number a page', async () => {
  const store = memoryStore(),
    entries = [];
  for (let n = 0; n < 130; n++) entries.push(await record(store, n, '2026-12-01T00:00:00.000Z', n % 3 === 0));
  const { items } = await readAll(store);
  assert.deepEqual(items, entries);
  assert.equal(store.calls.get, entries.length - Math.ceil(entries.length / 3));
});

test('a malformed entry stops the page, by metadata or by body', async () => {
  for (const metadata of [true, false]) {
    const store = memoryStore();
    await record(store, 1, 'not a time', metadata);
    await assert.rejects(journalPage(store, undefined, false), /deletion_journal_invalid/);
  }
  const store = memoryStore();
  await store.put(`deletion-journal/${idOf(1)}/content.json`, JSON.stringify({ id: idOf(2), scope: 'content' }));
  await assert.rejects(journalPage(store, undefined, false), /deletion_journal_invalid/);
});

test('only entries older than 60 days are old, and moving them loses none', async () => {
  const store = memoryStore(),
    old = [];
  for (let n = 0; n < 1500; n++) old.push(await record(store, n, '2026-10-22T23:59:59.999Z'));
  const kept = await record(store, 9000, '2026-10-23T00:00:00.000Z');
  const { items } = await readAll(store);
  assert.deepEqual(oldDeletions(items, '2026-12-22'), old);
  assert.equal(await hasArchive(store), false);
  for (let from = 0; from < old.length; from += ARCHIVE_BATCH)
    await archiveDeletions(store, `2026-12-22/x-${from}`, old.slice(from, from + ARCHIVE_BATCH));
  assert.equal(await hasArchive(store), true);
  assert.deepEqual((await readAll(store)).items, [kept]);
  const archived = [];
  for (let cursor = ''; cursor !== null;) {
    const page = await archivePage(store, cursor);
    archived.push(...page.items);
    cursor = page.cursor;
  }
  assert.deepEqual(archived, old);
});
