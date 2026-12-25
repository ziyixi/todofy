/**
 * What BackupObjects does with the objects of one namespace (README "BackupObjects"), inside StorageState: for the apps
 * that call the entrypoint, and for Storage's own second copy (own-backup.ts). Every write is create-only, waits its
 * turn in the write queue and counts in the namespace's total. A refusal is an Error whose message is the Storage
 * reason alone: that is all that crosses RPC, and never a provider's text.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { RpcError } from '@ziyixi/proto/rpc-status';
import { ListObjectsResponseSchema, ObjectMetadataSchema } from '@ziyixi/proto/storage/objects/v1/objects_pb';
import { Client_Access } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { toWire, WireJsonError } from '@ziyixi/proto/wire-json';
import type { Dropbox } from './dropbox.ts';
import { badRequest } from './errors.ts';
import { objectKey } from './keys.ts';
import { listObjects, readObject, statObject, writeObject } from './objects.ts';
import type { Quota } from './quota.ts';
import type { WriteDays } from './write-days.ts';

export interface HeldParts {
  readonly dropbox: Dropbox;
  readonly quota: Pick<Quota, 'startTier' | 'refuseWrite' | 'add'>;
  readonly writes: Pick<WriteDays, 'wrote'>;
  /** Counts a write that did not go through. */
  readonly failed: (namespace: string, error: unknown) => void;
  /** What signs a listing's continuations. */
  readonly cursorSecret: () => string;
}

/**
 * An error as its Storage reason alone: an RpcError's reason, a malformed body's BAD_REQUEST. Any other is a fault of
 * this code, whose class the log names, never its text.
 */
export function reasonOnly(error: unknown): Error {
  if (error instanceof WireJsonError) return new Error('BAD_REQUEST');
  if (error instanceof RpcError) return new Error(error.reason);
  console.error(
    JSON.stringify({ event: 'backup_objects_failed', error: error instanceof Error ? error.name : 'none' }),
  );
  return new Error('INTERNAL');
}

/**
 * A failed call of StorageState as the reason its caller gets. StorageState rejects with a reason only (reasonOnly), so
 * any other text is the runtime's: the object was reset, overloaded or cut off. That is STATE_LOST, and the log keeps
 * how the runtime marked it, never its text.
 */
export function callReason(error: unknown): Error {
  if (error instanceof Error && /^[A-Z][A-Z_]{0,47}$/.test(error.message)) return new Error(error.message);
  const { retryable, overloaded, remote } = (error ?? {}) as Partial<Record<string, unknown>>;
  console.error(
    JSON.stringify({
      event: 'backup_objects_state_lost',
      retryable: retryable === true,
      overloaded: overloaded === true,
      remote: remote === true,
    }),
  );
  return new Error('STATE_LOST');
}

const absent = (error: unknown): boolean => error instanceof RpcError && error.reason === 'NOT_FOUND';

export class HeldObjects {
  private readonly parts: HeldParts;
  private readonly refuse: () => void;

  /** `refuse` throws while nothing may be answered. */
  constructor(parts: HeldParts, refuse: () => void) {
    this.parts = parts;
    this.refuse = refuse;
  }

  /** A create-only write into `namespace`, refused at the quota like an application key's; the created metadata. */
  async create(
    namespace: string,
    key: unknown,
    sizeBytes: unknown,
    contentHash: unknown,
    body: ReadableStream<Uint8Array>,
  ): Promise<string> {
    const { dropbox, quota, writes, failed } = this.parts;
    try {
      this.refuse();
      if (typeof key !== 'string' || typeof sizeBytes !== 'number' || typeof contentHash !== 'string') badRequest();
      // A second copy is tier-A data: its namespace starts there, until the owner sets it otherwise.
      quota.startTier(namespace, 'a');
      quota.refuseWrite(namespace);
      const written = await writeObject({ namespace, access: Client_Access.READ_WRITE }, dropbox, {
        key: objectKey(key),
        mode: { '.tag': 'add' },
        length: sizeBytes,
        expectedHash: contentHash,
        body,
      });
      quota.add(namespace, written.addedBytes);
      writes.wrote(namespace, 1, written.addedBytes, Date.now());
      return await written.response.text();
    } catch (error) {
      await body.cancel().catch(() => undefined);
      failed(namespace, error);
      throw reasonOnly(error);
    }
  }

  /** One object's metadata; null when it is absent. */
  async stat(namespace: string, key: unknown): Promise<string | null> {
    try {
      this.refuse();
      if (typeof key !== 'string') badRequest();
      const object = await statObject(namespace, objectKey(key), this.parts.dropbox);
      return JSON.stringify(toWire(ObjectMetadataSchema, object));
    } catch (error) {
      if (absent(error)) return null;
      throw reasonOnly(error);
    }
  }

  /** One object's metadata and content; null when it is absent. */
  async get(namespace: string, key: unknown): Promise<{ metadata: string; body: ReadableStream<Uint8Array> } | null> {
    try {
      this.refuse();
      if (typeof key !== 'string') badRequest();
      const read = await readObject(namespace, objectKey(key), this.parts.dropbox);
      return { metadata: JSON.stringify(toWire(ObjectMetadataSchema, read.object)), body: read.body };
    } catch (error) {
      if (absent(error)) return null;
      throw reasonOnly(error);
    }
  }

  /** One listing page, its continuation bound to the namespace as the list route's is. */
  async list(namespace: string, prefix: unknown, cursor: unknown, pageSize: unknown): Promise<string> {
    try {
      this.refuse();
      if (
        typeof prefix !== 'string' ||
        typeof cursor !== 'string' ||
        typeof pageSize !== 'number' ||
        !Number.isSafeInteger(pageSize) ||
        pageSize < 0
      )
        badRequest();
      const { dropbox, cursorSecret } = this.parts;
      const page = await listObjects(namespace, { prefix, cursor, pageSize }, dropbox, cursorSecret());
      return JSON.stringify(toWire(ListObjectsResponseSchema, page));
    } catch (error) {
      throw reasonOnly(error);
    }
  }
}

/** One namespace's objects as the BackupObjects entrypoint answers them, for a copy made inside this object. */
export function objectsOf(held: HeldObjects, namespace: string): Required<BackupObjects> {
  return {
    create: async (key, sizeBytes, contentHash, body) =>
      JSON.parse(await held.create(namespace, key, sizeBytes, contentHash, body)) as unknown,
    stat: async (key) => {
      const answer = await held.stat(namespace, key);
      return answer === null ? null : (JSON.parse(answer) as unknown);
    },
    list: async (prefix, cursor, pageSize) =>
      JSON.parse(await held.list(namespace, prefix, cursor, pageSize)) as unknown,
    get: async (key) => {
      const answer = await held.get(namespace, key);
      return answer === null ? null : { metadata: JSON.parse(answer.metadata) as unknown, body: answer.body };
    },
  };
}
