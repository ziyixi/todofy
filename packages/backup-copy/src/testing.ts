/**
 * Test doubles of Storage's BackupObjects for the apps' tests (`@ziyixi/backup-copy/testing`); never in a bundle a
 * release ships. FakeBackupObjects is an in-memory one for Node; FAKE_BACKUP_OBJECTS_SCRIPT is a Worker module for
 * Miniflare whose named entrypoint `BackupObjects` the app's binding reaches as it reaches Storage's, through a real
 * service binding with a streamed body. Both check a create's length and content hash as Storage does, are
 * create-only (REVISION_CONFLICT), list a prefix a page at a time (the cursor an offset; a `list` fault fails the next
 * listings), read an object back (`get`; a `get` fault fails the next reads), answer storage.objects.v1 wire JSON and
 * record every call; a fault fails the next creates, after storing the object when `land` (a create whose answer was
 * lost).
 */
import { contentHashOf } from './content-hash.ts';
import type { BackupObjects, CopyKv } from './copy.ts';

export interface FakeCall {
  readonly method: 'create' | 'stat' | 'list' | 'get';
  readonly key: string;
  readonly at: number;
}
export interface FakeFault {
  /** The next this many creates reject with `reason` (default UNAVAILABLE). */
  create?: number;
  /** Store the object before rejecting: the create landed and its answer was lost. */
  land?: boolean;
  reason?: string;
  /** The next this many listings reject with UNAVAILABLE. */
  list?: number;
  /** The next this many reads (get) reject with UNAVAILABLE. */
  get?: number;
  /** FakeBackupObjects only: every call rejects with this reason (Storage without a Dropbox connection, or restoring). */
  refuse?: string;
}

/** A listing page as Storage answers it: the keys under `prefix` in key order from the cursor's offset. */
function listPage(
  keys: readonly string[],
  objects: (key: string) => unknown,
  prefix: string,
  cursor: string,
  pageSize: number,
): unknown {
  const matching = keys.filter((key) => key.startsWith(prefix)).sort();
  const from = cursor === '' ? 0 : Number(cursor.slice('page:'.length));
  if (!Number.isSafeInteger(from) || from < 0 || (cursor !== '' && !cursor.startsWith('page:')))
    throw new Error('CURSOR_INVALID');
  const size = Math.min(pageSize || 100, 100);
  const page = matching.slice(from, from + size);
  return {
    objects: page.map(objects),
    next_cursor: from + size < matching.length ? 'page:' + String(from + size) : '',
  };
}

/** An in-memory BackupObjects namespace. */
export class FakeBackupObjects implements BackupObjects {
  readonly objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; hash: string; revision: string }>();
  readonly calls: FakeCall[] = [];
  fault: FakeFault = {};
  private revisions = 0;

  async create(
    key: string,
    sizeBytes: number,
    contentHash: string,
    body: ReadableStream<Uint8Array>,
  ): Promise<unknown> {
    this.calls.push({ method: 'create', key, at: Date.now() });
    if (this.fault.refuse !== undefined) throw new Error(this.fault.refuse);
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.byteLength !== sizeBytes) throw new Error('UPLOAD_LENGTH_MISMATCH');
    if ((await contentHashOf(bytes)) !== contentHash) throw new Error('UPLOAD_HASH_MISMATCH');
    if ((this.fault.create ?? 0) > 0) {
      this.fault = { ...this.fault, create: (this.fault.create ?? 0) - 1 };
      if (this.fault.land === true && !this.objects.has(key)) this.store(key, bytes, contentHash);
      throw new Error(this.fault.reason ?? 'UNAVAILABLE');
    }
    if (this.objects.has(key)) throw new Error('REVISION_CONFLICT');
    return this.store(key, bytes, contentHash);
  }

  stat(key: string): Promise<unknown> {
    this.calls.push({ method: 'stat', key, at: Date.now() });
    if (this.fault.refuse !== undefined) return Promise.reject(new Error(this.fault.refuse));
    return Promise.resolve(this.metadata(key));
  }

  list(prefix: string, cursor: string, pageSize: number): Promise<unknown> {
    this.calls.push({ method: 'list', key: prefix, at: Date.now() });
    if (this.fault.refuse !== undefined) return Promise.reject(new Error(this.fault.refuse));
    if ((this.fault.list ?? 0) > 0) {
      this.fault = { ...this.fault, list: (this.fault.list ?? 0) - 1 };
      return Promise.reject(new Error('UNAVAILABLE'));
    }
    try {
      return Promise.resolve(listPage([...this.objects.keys()], (key) => this.metadata(key), prefix, cursor, pageSize));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  get(key: string): Promise<{ metadata: unknown; body: ReadableStream<Uint8Array> } | null> {
    this.calls.push({ method: 'get', key, at: Date.now() });
    if (this.fault.refuse !== undefined) return Promise.reject(new Error(this.fault.refuse));
    if ((this.fault.get ?? 0) > 0) {
      this.fault = { ...this.fault, get: (this.fault.get ?? 0) - 1 };
      return Promise.reject(new Error('UNAVAILABLE'));
    }
    const object = this.objects.get(key);
    if (!object) return Promise.resolve(null);
    return Promise.resolve({
      metadata: this.metadata(key),
      body: new Response(object.bytes.slice()).body ?? new Blob([]).stream(),
    });
  }

  private metadata(key: string): unknown {
    const object = this.objects.get(key);
    return object
      ? { key, revision: object.revision, size_bytes: object.bytes.byteLength, content_hash: object.hash }
      : null;
  }

  /** Puts an object without a call, as if an earlier copy (or another writer) made it. */
  async preload(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    this.store(key, bytes, await contentHashOf(bytes));
  }

  private store(key: string, bytes: Uint8Array<ArrayBuffer>, hash: string): unknown {
    this.revisions += 1;
    const revision = 'r' + String(this.revisions);
    this.objects.set(key, { bytes, hash, revision });
    return { key, revision, size_bytes: bytes.byteLength, content_hash: hash };
  }
}

/** A key-value storage that copies values in and out, as a Durable Object's does. */
export class MemoryKv implements CopyKv {
  readonly values = new Map<string, unknown>();
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the shape of ctx.storage.kv.get<T>
  get<T = unknown>(key: string): T | undefined {
    return structuredClone(this.values.get(key)) as T | undefined;
  }
  put(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
}

/**
 * A Worker module (Miniflare `script`, `modules: true`) whose entrypoint `BackupObjects` is the fake namespace, kept in
 * the isolate. Its fetch handler is the test's view: GET /state answers {calls, objects: [{key, size_bytes,
 * content_hash}]}, GET /object?key= the bytes, POST /fault a FakeFault, POST /preload?key= puts the body, POST /reset.
 */
export const FAKE_BACKUP_OBJECTS_SCRIPT = String.raw`
import { WorkerEntrypoint } from 'cloudflare:workers';
const BLOCK = 4 * 1024 * 1024;
let objects = new Map();
let calls = [];
let fault = {};
let revisions = 0;
const hex = (bytes) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
async function hashOf(data) {
  const digests = new Uint8Array(Math.ceil(data.byteLength / BLOCK) * 32);
  for (let at = 0, i = 0; at < data.byteLength; at += BLOCK, i++)
    digests.set(new Uint8Array(await crypto.subtle.digest('SHA-256', data.subarray(at, at + BLOCK))), i * 32);
  return hex(await crypto.subtle.digest('SHA-256', digests));
}
function metadata(key) {
  const object = objects.get(key);
  return object ? { key, revision: object.revision, size_bytes: object.bytes.byteLength, content_hash: object.hash } : null;
}
function store(key, bytes, hash) {
  revisions += 1;
  const revision = 'r' + revisions;
  objects.set(key, { bytes, hash, revision });
  return { key, revision, size_bytes: bytes.byteLength, content_hash: hash };
}
export class BackupObjects extends WorkerEntrypoint {
  async create(key, sizeBytes, contentHash, body) {
    calls.push({ method: 'create', key, at: Date.now(), props: this.ctx.props ?? null });
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    if (bytes.byteLength !== sizeBytes) throw new Error('UPLOAD_LENGTH_MISMATCH');
    if ((await hashOf(bytes)) !== contentHash) throw new Error('UPLOAD_HASH_MISMATCH');
    if ((fault.create ?? 0) > 0) {
      fault = { ...fault, create: fault.create - 1 };
      if (fault.land === true && !objects.has(key)) store(key, bytes, contentHash);
      throw new Error(fault.reason ?? 'UNAVAILABLE');
    }
    if (objects.has(key)) throw new Error('REVISION_CONFLICT');
    return store(key, bytes, contentHash);
  }
  async stat(key) {
    calls.push({ method: 'stat', key, at: Date.now(), props: this.ctx.props ?? null });
    return metadata(key);
  }
  async get(key) {
    calls.push({ method: 'get', key, at: Date.now(), props: this.ctx.props ?? null });
    if ((fault.get ?? 0) > 0) { fault = { ...fault, get: fault.get - 1 }; throw new Error('UNAVAILABLE'); }
    const object = objects.get(key);
    return object ? { metadata: metadata(key), body: new Response(object.bytes.slice()).body } : null;
  }
  async list(prefix, cursor, pageSize) {
    calls.push({ method: 'list', key: prefix, at: Date.now(), props: this.ctx.props ?? null });
    if ((fault.list ?? 0) > 0) { fault = { ...fault, list: fault.list - 1 }; throw new Error('UNAVAILABLE'); }
    const matching = [...objects.keys()].filter((key) => key.startsWith(prefix)).sort();
    if (cursor !== '' && !/^page:[0-9]+$/.test(cursor)) throw new Error('CURSOR_INVALID');
    const from = cursor === '' ? 0 : Number(cursor.slice(5)), size = Math.min(pageSize || 100, 100);
    return { objects: matching.slice(from, from + size).map(metadata), next_cursor: from + size < matching.length ? 'page:' + (from + size) : '' };
  }
}
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/state') return Response.json({ calls, objects: [...objects].map(([key, o]) => ({ key, size_bytes: o.bytes.byteLength, content_hash: o.hash })) });
    if (url.pathname === '/object') {
      const object = objects.get(url.searchParams.get('key'));
      return object ? new Response(object.bytes) : new Response(null, { status: 404 });
    }
    if (url.pathname === '/fault') { fault = await request.json(); return new Response(null, { status: 204 }); }
    if (url.pathname === '/preload') {
      const bytes = new Uint8Array(await request.arrayBuffer());
      store(url.searchParams.get('key'), bytes, await hashOf(bytes));
      return new Response(null, { status: 204 });
    }
    if (url.pathname === '/reset') { objects = new Map(); calls = []; fault = {}; return new Response(null, { status: 204 }); }
    return new Response(null, { status: 404 });
  },
};
`;

/** The fake's view as its fetch handler answers it (GET /state). */
export interface FakeState {
  readonly calls: readonly (FakeCall & { readonly props: unknown })[];
  readonly objects: readonly { readonly key: string; readonly size_bytes: number; readonly content_hash: string }[];
}
