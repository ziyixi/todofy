import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { ClientSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { formatMatches } from '@ziyixi/proto/wire-json';
import type { Dropbox } from './dropbox.ts';
import { failure } from './errors.ts';
import { NAMESPACES_ROOT } from './keys.ts';
import type { Store } from './store.ts';

/** Objects and their bytes; the recent ones were written in the seven days before the scan started. */
export interface Totals {
  objects: number;
  bytes: number;
  recentObjects: number;
  recentBytes: number;
}

export interface FolderTotals extends Totals {
  readonly name: string;
}
export interface NamespaceTotals extends Totals {
  readonly name: string;
  readonly folders: FolderTotals[];
}

/** The object scan (the owner's, an operation's or the one that repeats by itself): one metadata value, rewritten with each page's totals and continuation. */
export interface Scan {
  readonly id: string;
  state: 'running' | 'succeeded' | 'failed';
  /** Milliseconds, like every time here. */
  readonly start: number;
  update: number;
  /** 0 while running. */
  end: number;
  /** Dropbox's continuation; empty before the first page. */
  cursor: string;
  pages: number;
  runs: number;
  /** Transient failures of the current page in a row. */
  retries: number;
  /** The Storage reason of a failed scan. */
  reason: string;
  objects: number;
  bytes: number;
  readonly namespaces: NamespaceTotals[];
}

/** Dropbox's approximate page size; a page of 1,000 file entries is about half a MiB of JSON. */
export const SCAN_PAGE_LIMIT = 1000;
/** With one token refresh, 41 of the 50 subrequests one Durable Object invocation may make. */
export const SCAN_PAGES_PER_RUN = 40;
export const SCAN_RUN_MS = 60_000;
/** About a million objects in 25 runs; a longer listing stops instead of spending the account's free quota. */
export const SCAN_MAX_PAGES = 1000;
/** A running scan that has not moved for this long has stopped and can be started again. */
export const SCAN_STALE_MS = 10 * 60_000;
export const SCAN_NEXT_RUN_MS = 1_000;
/**
 * A scan repeats this long after the totals were last set: a day before scan_stale (ops-status.ts
 * SCAN_STALE_SIGNAL_MS), so that signal means repeated scans failed.
 */
export const SCAN_REPEAT_MS = 6 * 86_400_000;
/** A scan that failed is tried again this much later. */
export const SCAN_RETRY_MS = 12 * 3_600_000;
/** A new connection's first scan waits this long, while its applications start to use it. */
export const SCAN_CONNECTED_MS = 3_600_000;
const RECENT_MS = 7 * 86_400_000;
const MAX_NAMESPACES = 64;
const MAX_FOLDERS = 32;
const MAX_RETRIES = 3;
const RETRY_MS = 30_000;
const MAX_RETRY_MS = 5 * 60_000;
const KEY = 'object_scan';

export function storedScan(store: Pick<Store, 'get'>): Scan | null {
  return store.get(KEY) as Scan | null;
}

/** A new scan, or the running one; the caller schedules the first run of a new scan. */
export function startScan(
  store: Pick<Store, 'get' | 'set'>,
  now = Date.now(),
): { readonly scan: Scan; readonly started: boolean } {
  const current = storedScan(store);
  if (current?.state === 'running' && now - current.update < SCAN_STALE_MS) return { scan: current, started: false };
  const scan: Scan = {
    id: crypto.randomUUID(),
    state: 'running',
    start: now,
    update: now,
    end: 0,
    cursor: '',
    pages: 0,
    runs: 0,
    retries: 0,
    reason: '',
    objects: 0,
    bytes: 0,
    namespaces: [],
  };
  store.set(KEY, scan);
  return { scan, started: true };
}

/**
 * Starts a scan for the owner, an operation or the schedule (repeatDue): refused with NOT_CONFIGURED while disconnected, else startScan's answer. `started`
 * runs, synchronously, for a new scan only (state.ts records it for the quota and schedules its first run).
 */
export function beginScan(
  store: Pick<Store, 'get' | 'set' | 'connection'>,
  started: (scan: Scan) => void,
  now = Date.now(),
): { readonly scan: Scan; readonly started: boolean } {
  if (store.connection() === null) throw failure(Code.FAILED_PRECONDITION, 'NOT_CONFIGURED');
  const begun = startScan(store, now);
  if (begun.started) started(begun.scan);
  return begun;
}

/**
 * When the scan that repeats by itself is due, with none running: never while disconnected. `reconciled` as the
 * quota's; totals set before this connection was made are another account's or a restored backup's, so they wait for
 * no week.
 */
export function repeatDue(store: Pick<Store, 'get' | 'connection'>, reconciled: number): number {
  const connection = store.connection();
  if (connection === null) return Infinity;
  const connected = connection.connectTime ?? 0;
  return Math.max(
    reconciled < connected ? 0 : reconciled + SCAN_REPEAT_MS,
    (storedScan(store)?.end ?? 0) + SCAN_RETRY_MS,
    connected + SCAN_CONNECTED_MS,
  );
}

function add(totals: Totals, size: number, recent: boolean): void {
  totals.objects++;
  totals.bytes += size;
  if (recent) {
    totals.recentObjects++;
    totals.recentBytes += size;
  }
}

/** The named totals in a list, added while the list holds fewer than `limit`; null once it is full. */
function entry<T extends { readonly name: string }>(list: T[], name: string, limit: number, create: () => T): T | null {
  const found = list.find((item) => item.name === name);
  if (found !== undefined) return found;
  if (list.length >= limit) return null;
  const created = create();
  list.push(created);
  return created;
}

const zero = (): Totals => ({ objects: 0, bytes: 0, recentObjects: 0, recentBytes: 0 });

/**
 * Adds one page's files by namespace and by the first segment of their keys. Every entry is checked before any is
 * added. An object outside a namespace folder counts only in the scan's totals.
 */
/** A listing page's files: each one's lower-case path, its size and whether it changed since the scan began. */
function scannedFiles(
  entries: unknown,
  start: number,
): { readonly path: string; readonly size: number; readonly recent: boolean }[] {
  if (!Array.isArray(entries)) throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  const files: { readonly path: string; readonly size: number; readonly recent: boolean }[] = [];
  for (const value of entries as unknown[]) {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    const item = value as Record<string, unknown>;
    if (item['.tag'] !== 'file') continue;
    if (
      typeof item.path_lower !== 'string' ||
      typeof item.size !== 'number' ||
      !Number.isSafeInteger(item.size) ||
      item.size < 0
    ) {
      throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
    }
    const modified = typeof item.server_modified === 'string' ? Date.parse(item.server_modified) : Number.NaN;
    files.push({ path: item.path_lower, size: item.size, recent: modified >= start - RECENT_MS });
  }
  return files;
}

export function addPage(scan: Scan, entries: unknown): void {
  for (const file of scannedFiles(entries, scan.start)) {
    scan.objects++;
    scan.bytes += file.size;
    const parts = file.path.startsWith(NAMESPACES_ROOT + '/')
      ? file.path.slice(NAMESPACES_ROOT.length + 1).split('/')
      : [];
    const name = parts[0] ?? '';
    if (parts.length < 2 || !formatMatches(ClientSchema.file, 'Namespace', name)) continue;
    const namespace = entry(scan.namespaces, name, MAX_NAMESPACES, () => ({ name, ...zero(), folders: [] }));
    if (namespace === null) continue;
    add(namespace, file.size, file.recent);
    // An object at the namespace's root has the folder ''.
    const folderName = parts.length > 2 ? (parts[1] ?? '') : '';
    const folder = entry(namespace.folders, folderName, MAX_FOLDERS, () => ({ name: folderName, ...zero() }));
    if (folder !== null) add(folder, file.size, file.recent);
  }
}

function retryDelay(error: RpcError): number {
  const seconds = Number(error.headers['retry-after']);
  return Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_RETRY_MS, Math.max(1_000, seconds * 1000)) : RETRY_MS;
}

/**
 * One alarm run of the running scan: at most 40 pages or a minute. Each page's totals are written with its
 * continuation, so an interrupted run repeats at most one page. Answers when the next run should start, or null
 * once the scan ended or another replaced it. Never throws: a failure ends the scan with its reason.
 */
/** The scan's next listing page, with a usable cursor when more follow. */
async function scanPage(
  scan: Scan,
  dropbox: Pick<Dropbox, 'scanPage'>,
): Promise<{ readonly has_more: boolean; readonly cursor: string; readonly entries: unknown }> {
  const answer =
    scan.cursor === ''
      ? await dropbox.scanPage('files/list_folder', {
          path: NAMESPACES_ROOT,
          recursive: true,
          include_deleted: false,
          include_non_downloadable_files: false,
          limit: SCAN_PAGE_LIMIT,
        })
      : await dropbox.scanPage('files/list_folder/continue', { cursor: scan.cursor });
  if (
    typeof answer.has_more !== 'boolean' ||
    typeof answer.cursor !== 'string' ||
    (answer.has_more && answer.cursor === '')
  )
    throw failure(Code.UNAVAILABLE, 'PROVIDER_RESPONSE_INVALID');
  return { has_more: answer.has_more, cursor: answer.cursor, entries: answer.entries };
}

export async function runScan(
  store: Pick<Store, 'get' | 'set'>,
  dropbox: Pick<Dropbox, 'scanPage'>,
  now = (): number => Date.now(),
): Promise<number | null> {
  const scan = storedScan(store);
  if (scan?.state !== 'running') return null;
  const begun = now();
  scan.runs++;
  const end = (state: 'succeeded' | 'failed', reason = ''): null => {
    scan.state = state;
    scan.reason = reason;
    scan.end = now();
    scan.update = scan.end;
    store.set(KEY, scan);
    return null;
  };
  for (let page = 0; page < SCAN_PAGES_PER_RUN && now() - begun < SCAN_RUN_MS; page++) {
    if (scan.pages >= SCAN_MAX_PAGES) return end('failed', 'SCAN_PAGE_LIMIT');
    let next: { readonly more: boolean; readonly cursor: string };
    try {
      const answer = await scanPage(scan, dropbox);
      if (storedScan(store)?.id !== scan.id) return null;
      addPage(scan, answer.entries);
      next = { more: answer.has_more, cursor: answer.cursor };
    } catch (error) {
      if (storedScan(store)?.id !== scan.id) return null;
      const reason = error instanceof RpcError ? error.reason : 'INTERNAL';
      // No namespace has written an object yet.
      if (reason === 'NOT_FOUND' && scan.cursor === '') return end('succeeded');
      // A rate limit, an outage or a page that broke off or could not be read; a reset cursor or refusal is final.
      if (error instanceof RpcError && error.code === Code.UNAVAILABLE && scan.retries < MAX_RETRIES) {
        scan.retries++;
        scan.update = now();
        store.set(KEY, scan);
        return scan.update + retryDelay(error);
      }
      return end('failed', reason);
    }
    scan.retries = 0;
    scan.pages++;
    scan.cursor = next.cursor;
    scan.update = now();
    if (!next.more) return end('succeeded');
    store.set(KEY, scan);
  }
  return now() + SCAN_NEXT_RUN_MS;
}
