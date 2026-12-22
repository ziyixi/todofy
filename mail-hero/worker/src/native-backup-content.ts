/**
 * The bytes of the mail files (raw mail, parsed mail, attachments, payloads) as BACKUP_STORE keeps them: each different
 * content once, at `content/<its SHA-256>.bin`, however many snapshots and files name it (native-backup-format.ts
 * `shared`). A daily snapshot so writes only what is new since the last one, and still reads every file it names from
 * its first byte to its last: the mail file to know its SHA-256, and the stored bytes to know that they are whole.
 *
 * The name is the check: an object here never changes, two files with the same bytes share it, and bytes damaged in the
 * bucket are found by the next snapshot and written again from the mail file. The cleanup is
 * native-backup-artifacts.ts cleanContent.
 */
import { sha256Stream } from './backup-checksum.ts';
import { contentKey, type NativeBackupObject } from './native-backup-format.ts';

/** The most R2 calls keepContent makes, over both buckets. */
export const KEEP_CALLS = 5;

/** An R2 body's stream: R2 yields bytes, which the Workers types leave as any. */
const r2Bytes = (object: R2ObjectBody): ReadableStream<Uint8Array> => object.body as ReadableStream<Uint8Array>;
function fail(code: string): never {
  throw new Error(code);
}

/** The mail file as the snapshot's inventory listed it: its frozen ETag, its size. */
async function open(mail: R2Bucket, source: NativeBackupObject): Promise<R2ObjectBody> {
  const object = await mail.get(source.key, { onlyIf: { etagMatches: source.etag } });
  if (!object || !('body' in object) || object.size !== source.size) return fail('native_backup_source_changed');
  return object;
}

/** Whether the bucket holds the bytes with this SHA-256, read back whole. */
async function holds(store: R2Bucket, sha256: string): Promise<boolean> {
  const object = await store.get(contentKey(sha256));
  return object !== null && (await sha256Stream(r2Bytes(object))).sha256 === sha256;
}

/** Makes sure the bucket holds a mail file's bytes whole. Answers their SHA-256 and the R2 calls it took. The bytes are
 * streamed, never held in memory: the first read finds the hash, and the second, only for new bytes, writes them under
 * it; R2 refuses the write when the bytes it received hash to anything else. */
export async function keepContent(
  mail: R2Bucket,
  store: R2Bucket,
  source: NativeBackupObject,
): Promise<{ sha256: string; calls: number }> {
  const { sha256, bytes } = await sha256Stream(r2Bytes(await open(mail, source)));
  if (bytes !== source.size) fail('native_backup_source_changed');
  if (await holds(store, sha256)) return { sha256, calls: 2 };
  const again = await open(mail, source),
    fixed = new FixedLengthStream(source.size),
    pipe = r2Bytes(again).pipeTo(fixed.writable);
  pipe.catch(() => {});
  try {
    await store.put(contentKey(sha256), fixed.readable, {
      sha256,
      httpMetadata: { contentType: 'application/octet-stream' },
      customMetadata: { sha256 },
    });
    await pipe;
  } catch (error) {
    await fixed.readable.cancel().catch(() => {});
    throw error;
  }
  if (!(await holds(store, sha256))) fail('native_backup_readback_failed');
  return { sha256, calls: KEEP_CALLS };
}
