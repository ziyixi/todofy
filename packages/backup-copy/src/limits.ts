/**
 * How long a step waits for Storage: a binding call takes no AbortSignal, and one that never answers would hold the
 * app's Alarm, and with it the backup of the next day. A call given up on fails its step, which is tried again RETRY_MS
 * later; what it did meanwhile is found by the metadata that step reads first.
 */
import type { BackupObjects } from './copy.ts';

/** One call, the largest object's upload or download included (each app's app.toml declares it for its storage dependency). */
export const CALL_MS = 120_000;

/** What `call` answers, or a StorageTimeout after CALL_MS. */
export async function answered<T>(call: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error('storage_timeout');
      error.name = 'StorageTimeout';
      reject(error);
    }, CALL_MS);
  });
  try {
    return await Promise.race([call, late]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The binding with every call `answered`. */
export function limited(copies: BackupObjects): BackupObjects {
  return {
    create: (key, sizeBytes, contentHash, body) => answered(copies.create(key, sizeBytes, contentHash, body)),
    stat: (key) => answered(copies.stat(key)),
    list: (prefix, cursor, pageSize) => answered(copies.list(prefix, cursor, pageSize)),
  };
}
