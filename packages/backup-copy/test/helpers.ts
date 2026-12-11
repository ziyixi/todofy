/** A bucket in memory (R2's get, with onlyIf etagMatches), synthetic backups in it, and Dropbox's hash by Node. */
import { createHash } from 'node:crypto';
import type { CopySource, SourceObject } from '../src/index.ts';

/** Dropbox's content hash, computed independently of src/content-hash.ts. */
export function dropboxHash(bytes: Uint8Array): string {
  const hash = createHash('sha256');
  for (let at = 0; at < bytes.byteLength; at += 4 << 20)
    hash.update(
      createHash('sha256')
        .update(bytes.subarray(at, at + (4 << 20)))
        .digest(),
    );
  return hash.digest('hex');
}

/** Bytes that differ by `seed`, of length `size`. */
export function synthetic(size: number, seed = 1): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  let value = seed * 2654435761;
  for (let index = 0; index < size; index++) {
    value = (value * 1103515245 + 12345) >>> 0;
    bytes[index] = value >>> 24;
  }
  return bytes;
}

/** A stream of `bytes` in chunks of `chunk` bytes. */
export function chunked(bytes: Uint8Array<ArrayBuffer>, chunk: number): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) controller.close();
      else {
        controller.enqueue(bytes.slice(at, at + chunk));
        at += chunk;
      }
    },
  });
}

/** R2's get as the copy uses it (size, etag, body, arrayBuffer, text, and onlyIf etagMatches), head, and put. */
export class MemoryBucket {
  readonly objects = new Map<string, { bytes: Uint8Array<ArrayBuffer>; etag: string }>();
  readonly reads: string[] = [];
  /** Keys whose next get rejects (R2 failing). */
  readonly failing = new Set<string>();
  private etags = 0;

  put(key: string, value: Uint8Array<ArrayBuffer> | string): void {
    this.etags += 1;
    this.objects.set(key, {
      bytes: typeof value === 'string' ? new Uint8Array(new TextEncoder().encode(value)) : value,
      etag: 'e' + String(this.etags),
    });
  }

  /** R2's head: the object's size and etag, or null. */
  head(key: string): Promise<unknown> {
    const object = this.objects.get(key);
    return Promise.resolve(object ? { key, size: object.bytes.byteLength, etag: object.etag } : null);
  }

  get(key: string, options?: { onlyIf?: { etagMatches?: string } }): Promise<unknown> {
    this.reads.push(key);
    if (this.failing.delete(key)) return Promise.reject(new Error('synthetic R2 failure'));
    const object = this.objects.get(key);
    if (!object) return Promise.resolve(null);
    const head = { key, size: object.bytes.byteLength, etag: object.etag };
    if (options?.onlyIf?.etagMatches !== undefined && options.onlyIf.etagMatches !== object.etag)
      return Promise.resolve(head);
    const body = chunked(object.bytes, 1 << 20);
    return Promise.resolve({
      ...head,
      body,
      arrayBuffer: async () => await new Response(body).arrayBuffer(),
      text: async () => await new Response(body).text(),
    });
  }

  get bucket(): R2Bucket {
    return this as unknown as R2Bucket;
  }
}

/** A synthetic backup's manifest: parts under its prefix, and shared objects under `shared/`. */
export interface Synthetic {
  parts: { key: string; bytes: number }[];
  shared?: { key: string; bytes: number }[];
}

/** Puts a backup under `prefix` with `sizes` parts (and `shared` objects, kept apart from the prefix) and its manifest. */
export function putBackup(
  bucket: MemoryBucket,
  prefix: string,
  sizes: number[],
  shared: string[] = [],
  seed = 1,
): Synthetic {
  const parts = sizes.map((size, index) => {
    const key = `${prefix}t/${String(index + 1).padStart(5, '0')}.ndjson.gz`;
    bucket.put(key, synthetic(size, seed * 1000 + index));
    return { key, bytes: size };
  });
  const objects = shared.map((name) => {
    const key = `shared/${name}`;
    if (!bucket.objects.has(key)) bucket.put(key, synthetic(64, name.length));
    return { key, bytes: bucket.objects.get(key)?.bytes.byteLength ?? 0 };
  });
  const manifest: Synthetic = { parts, shared: objects };
  bucket.put(`${prefix}manifest.json`, JSON.stringify(manifest));
  return manifest;
}

function readJson(text: string): Partial<Synthetic> | null {
  try {
    return JSON.parse(text) as Partial<Synthetic>;
  } catch {
    return null;
  }
}

/** The source of putBackup's backups. */
export function source(bucket: MemoryBucket | undefined): CopySource {
  return {
    bucket: bucket?.bucket,
    objects: (manifest) => {
      const value = readJson(manifest);
      if (value === null || !Array.isArray(value.parts)) return 'manifest_invalid';
      return [...value.parts, ...(value.shared ?? []).map((object): SourceObject => ({ ...object, shared: true }))];
    },
    shared: (manifest) => new Set((readJson(manifest)?.shared ?? []).map((object) => object.key)),
  };
}

/** A synthetic snapshot: object files the namespace keeps once (each under `objects/<name>`), then control files. */
export interface Snapshot {
  objects: { path: string; bytes: number }[];
  controls: { path: string; bytes: number }[];
}

/**
 * Puts a snapshot under `prefix`, Mail Hero's layout: its object files under `<prefix>objects/<name>` (the same bytes
 * for a name in every snapshot), `controls` control files, and its manifest.
 */
export function putSnapshot(
  bucket: MemoryBucket,
  prefix: string,
  names: string[],
  controls: number[] = [10],
  seed = 1,
): Snapshot {
  const objects = names.map((name) => {
    const path = `objects/${name}`;
    bucket.put(prefix + path, synthetic(32 + name.length, name.charCodeAt(0)));
    return { path, bytes: 32 + name.length };
  });
  const files = controls.map((size, index) => {
    const path = `control-${String(index + 1)}.json`;
    bucket.put(prefix + path, synthetic(size, seed * 1000 + index));
    return { path, bytes: size };
  });
  const snapshot: Snapshot = { objects, controls: files };
  bucket.put(`${prefix}manifest.json`, JSON.stringify(snapshot));
  return snapshot;
}

function readSnapshot(text: string): Partial<Snapshot> | null {
  try {
    return JSON.parse(text) as Partial<Snapshot>;
  } catch {
    return null;
  }
}

/** The source of putSnapshot's snapshots: object files to their target under `objects/`, listed there. */
export function snapshotSource(bucket: MemoryBucket): CopySource {
  return {
    bucket: bucket.bucket,
    objects: (manifest, prefix) => {
      const value = readSnapshot(manifest);
      if (value === null || !Array.isArray(value.objects) || !Array.isArray(value.controls)) return 'manifest_invalid';
      return [
        ...value.objects.map((file): SourceObject => ({
          key: prefix + file.path,
          target: file.path,
          bytes: file.bytes,
          shared: true,
        })),
        ...value.controls.map((file): SourceObject => ({ key: prefix + file.path, bytes: file.bytes })),
      ];
    },
    shared: (manifest) => new Set((readSnapshot(manifest)?.objects ?? []).map((file) => file.path)),
    listed: 'objects/',
  };
}
