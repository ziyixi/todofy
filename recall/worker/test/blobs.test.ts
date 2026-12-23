// Reading a blob back from R2 (src/blobs.ts) within its limit: the object and its bytes, both or neither. The archive
// pass holds the queue it shares with uploads, so bytes that never come must end it like a get that never answers.
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { archivePass } from '../src/backup.ts';
import { readBlob, readText } from '../src/blobs.ts';
import { DROPBOX } from '../src/dropbox.ts';
import { BUCKET_WAIT_MS } from '../src/limits.ts';
import { hostKey } from '../src/store.ts';
import { memoryStore } from './sqlite.ts';

const NOW = Date.parse('2027-12-01T04:00:00Z');
const PATH = '2027/12/00000000-0000-4000-8000-000000000001.txt.gz';
const never = () => new Promise<never>(() => undefined);

/** A bucket whose every get answers what `get` does. */
const bucket = (get: () => Promise<unknown>) => ({ get }) as unknown as R2Bucket;

/** An object in R2, or one whose bytes never come. */
const object = (bytes: Uint8Array | null) => ({
  arrayBuffer: () => (bytes === null ? never() : Promise.resolve(new Uint8Array(bytes).buffer)),
});

/** A connected archive with one document to write. */
function store() {
  const made = memoryStore();
  const target = 'dbid:AASynthetic syntheticappkey1';
  for (const [key, value] of Object.entries({
    dropbox_refresh_token: 'r',
    dropbox_app_key: 'syntheticappkey1',
    dropbox_connected_ms: String(NOW),
    archive_target: target,
    archive_checked: target,
    archive_version: target,
    seq: '1',
  }))
    made.setMeta(key, value);
  made.insert('pages', {
    id: 'a'.repeat(32),
    url: 'https://docs.example.com/',
    title: 'Guide',
    host_key: hostKey('docs.example.com'),
    first_visit_ms: 0,
    last_visit_ms: 0,
  });
  made.insert('documents', {
    id: PATH.slice(8, 44),
    seq: 1,
    seq_ms: NOW - 60_000,
    page_rowid: 1,
    visit: '00000000-0000-4000-8000-000000000002',
    device_id: '5d0c3b52-8a5e-4f8e-9b8e-2d7c1a6f4e10',
    device_label: 'MacBook · 工作',
    capture_ms: NOW - 120_000,
    url: 'https://docs.example.com/',
    url_truncated: 0,
    title: 'Guide',
    description: '',
    blob_path: PATH,
    sha256: 'a'.repeat(64),
    stored_bytes: 10,
    text_bytes: 10,
    text_sha256: 'b'.repeat(64),
    truncated: 0,
  });
  return made;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

it('reads a blob and a text, and null for an object R2 lacks', async () => {
  const stored = bucket(() => Promise.resolve(object(gzipSync('数据库'))));
  expect(await readText(stored, PATH)).toBe('数据库');
  expect(await readBlob(stored, PATH)).toEqual(new Uint8Array(gzipSync('数据库')));
  const empty = bucket(() => Promise.resolve(null));
  expect([await readBlob(empty, PATH), await readText(empty, PATH)]).toEqual([null, null]);
});

it('stops waiting for an object whose bytes never come', async () => {
  const stalled = bucket(() => Promise.resolve(object(null)));
  const reads = [readBlob(stalled, PATH), readText(stalled, PATH)].map((read) => expect(read).rejects.toThrow('R2'));
  await vi.advanceTimersByTimeAsync(BUCKET_WAIT_MS);
  await Promise.all(reads);
});

it('ends an archive pass that waits for them, to try again later', async () => {
  const made = store();
  const pass = async () => {
    for (;;) {
      const result = await archivePass({
        store: made,
        bucket: bucket(() => Promise.resolve(object(null))),
        fetch: () => Promise.reject(new Error('Dropbox is not reached')),
        endpoints: DROPBOX,
        now: NOW,
        transact: (fn) => fn(),
        host: 'recall.example.com',
        session: { token: 'synthetic', expiresAt: NOW + 3_600_000 },
      });
      if (result.state !== 'more') return result.state;
    }
  };
  const ended = pass();
  await vi.advanceTimersByTimeAsync(BUCKET_WAIT_MS);
  expect(await ended).toBe('retry');
  expect(made.getMeta('archive_error')).toContain('r2_unavailable');
});
