/**
 * The backups that a removed service left behind: the namespace `kv-copies` in Dropbox and the prefix `kv-copies/` of
 * the backup bucket, which nothing writes, reads or prunes any more. The owner let both go on 2026-12-26.
 *
 * Temporary, in two steps. First the Alarm's `retired` job counted what each place holds, and Ops reports it (counters
 * `retired_*`). Those counts are in LET_GO now, and the job deletes both places, exactly these two and only while
 * neither holds more than was let go; it counts again, and forgets the namespace once both are empty. The next change
 * takes this file out.
 *
 * It looks only while Storage still knows the namespace (its `namespaces` row), so a store that never held one does
 * nothing. Logs and counters carry counts only.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import type { StatusPart } from '@ziyixi/ops-kit';
import type { Dropbox } from './dropbox.ts';
import { providerRoot } from './keys.ts';

export const RETIRED_NAMESPACE = 'kv-copies';
export const RETIRED_PREFIX = 'kv-copies/';
export const RETIRED_KEY = 'retired_copy';
/** What the removed service's jobs kept in this object. */
export const RETIRED_STATE = ['kv_backup', 'kv_copy'] as const;
export const RETIRED_RETRY_MS = 3_600_000;
const FOLDER_PAGE = 500;
const BUCKET_PAGE = 1000;
const MAX_PAGES = 200;

export interface Held {
  readonly files: number;
  readonly bytes: number;
}
export interface Places {
  readonly bucket: Held;
  readonly folder: Held;
}
/** What the owner let go, as the job counted it on 2026-12-28; null: only count. */
export const LET_GO: Places | null = {
  bucket: { files: 65, bytes: 75_377_467 },
  folder: { files: 83, bytes: 98_187_743 },
};

export interface RetiredState {
  /** The LET_GO this was done for, as JSON: another one is another run. */
  readonly goal: string;
  readonly due: number;
  readonly found: Places | null;
}

export interface RetiredDeps {
  readonly kv: Pick<DurableObjectStorage['kv'], 'get' | 'put' | 'delete'>;
  readonly sql: Pick<SqlStorage, 'exec'>;
  readonly bucket: Pick<R2Bucket, 'list' | 'delete'>;
  readonly dropbox: Pick<Dropbox, 'json'>;
}

export function retiredState(kv: Pick<RetiredDeps['kv'], 'get'>): RetiredState | null {
  return kv.get<RetiredState>(RETIRED_KEY) ?? null;
}

/** When the job is due: at once for a new LET_GO, an hour after a failure, else never. */
export function retiredDue({ kv, sql }: Pick<RetiredDeps, 'kv' | 'sql'>, letGo = LET_GO): number {
  if (sql.exec('SELECT 1 FROM namespaces WHERE namespace = ?', RETIRED_NAMESPACE).toArray().length === 0)
    return Infinity;
  const state = retiredState(kv);
  return state?.goal === JSON.stringify(letGo) ? state.due : 0;
}

async function bucketKeys(bucket: RetiredDeps['bucket']): Promise<{ readonly keys: string[]; readonly held: Held }> {
  const keys: string[] = [];
  let bytes = 0;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const listed = await bucket.list({
      prefix: RETIRED_PREFIX,
      limit: BUCKET_PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const { key, size } of listed.objects) {
      if (!key.startsWith(RETIRED_PREFIX)) throw new Error('OUTSIDE_PREFIX');
      keys.push(key);
      bytes += size;
    }
    if (!listed.truncated) return { keys, held: { files: keys.length, bytes } };
    cursor = listed.cursor;
  }
  throw new Error('TOO_MANY_OBJECTS');
}

/** What the folder holds, its trash included; null when there is no such folder. */
async function folderHeld(dropbox: RetiredDeps['dropbox']): Promise<Held | null> {
  let files = 0;
  let bytes = 0;
  let answer: Record<string, unknown>;
  try {
    const path = providerRoot(RETIRED_NAMESPACE);
    answer = await dropbox.json('files/list_folder', {
      path,
      recursive: true,
      include_deleted: false,
      limit: FOLDER_PAGE,
    });
  } catch (error) {
    if (error instanceof RpcError && error.reason === 'NOT_FOUND') return null;
    throw error;
  }
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    if (!Array.isArray(answer.entries)) throw new Error('PROVIDER_RESPONSE_INVALID');
    for (const entry of answer.entries as Record<string, unknown>[]) {
      if (entry['.tag'] !== 'file') continue;
      if (typeof entry.size !== 'number') throw new Error('PROVIDER_RESPONSE_INVALID');
      files += 1;
      bytes += entry.size;
    }
    if (answer.has_more !== true) return { files, bytes };
    answer = await dropbox.json('files/list_folder/continue', { cursor: answer.cursor });
  }
  throw new Error('TOO_MANY_OBJECTS');
}

const within = (found: Held, allowed: Held) => found.files <= allowed.files && found.bytes <= allowed.bytes;
const NOTHING: Held = { files: 0, bytes: 0 };

async function look(deps: RetiredDeps) {
  const { keys, held } = await bucketKeys(deps.bucket);
  const folder = await folderHeld(deps.dropbox);
  return { keys, there: folder !== null, found: { bucket: held, folder: folder ?? NOTHING } };
}

/** One run: counts both places, deletes them when LET_GO covers what they hold, and records what is there now. */
export async function retiredStep(deps: RetiredDeps, now: number, letGo = LET_GO): Promise<void> {
  const goal = JSON.stringify(letGo);
  const last = retiredState(deps.kv)?.found ?? null;
  // Written first, so that a run that fails or that the platform ends comes an hour later, not before every other job.
  deps.kv.put(RETIRED_KEY, { goal, due: now + RETIRED_RETRY_MS, found: last } satisfies RetiredState);
  try {
    let { found, keys, there } = await look(deps);
    if (letGo !== null && within(found.bucket, letGo.bucket) && within(found.folder, letGo.folder)) {
      for (let index = 0; index < keys.length; index += BUCKET_PAGE)
        await deps.bucket.delete(keys.slice(index, index + BUCKET_PAGE));
      if (there) await deps.dropbox.json('files/delete_v2', { path: providerRoot(RETIRED_NAMESPACE) });
      ({ found, keys, there } = await look(deps));
      if (keys.length > 0 || there) throw new Error('STILL_THERE');
      for (const table of ['cleanup_entries', 'cleanup_batches', 'namespaces'])
        deps.sql.exec(`DELETE FROM ${table} WHERE namespace = ?`, RETIRED_NAMESPACE);
      for (const key of RETIRED_STATE) deps.kv.delete(key);
    }
    deps.kv.put(RETIRED_KEY, { goal, due: Infinity, found } satisfies RetiredState);
    console.log(JSON.stringify({ event: 'retired_copy', ...found }));
  } catch (error) {
    const reason = error instanceof RpcError ? error.reason : error instanceof Error ? error.message : 'INTERNAL';
    console.log(JSON.stringify({ event: 'retired_copy', error: reason }));
  }
}

/** ops-v1: what each place held at the last look, as four counters. */
export function retiredOps(state: RetiredState | null): StatusPart<never> {
  const found = state?.found ?? null;
  if (found === null) return {};
  return {
    counters: {
      retired_bucket_files: found.bucket.files,
      retired_bucket_bytes: found.bucket.bytes,
      retired_folder_files: found.folder.files,
      retired_folder_bytes: found.folder.bytes,
    },
  };
}
