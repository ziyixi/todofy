/**
 * Rolling retention of the second copies Storage plans itself (docs/backup-second-copies.md "Rolling retention"): every
 * namespace BACKUP_ROLLING_RETENTION lists whose copies are `backups/<job start>/` folders, complete once their
 * `manifest.json` is there (the apps that copy with @ziyixi/backup-copy, Todofy's copy and the VPS's backups). The code
 * backup's runs, whose manifests share bundles across folders, have their own planner (code-retention.ts) on the same
 * schedule. Mail Hero retires its own snapshots and the KV store its own bases; neither is planned here. Once a day per
 * namespace, in an Alarm invocation with no cleanup batch running and no object scan, a plan:
 *
 *   1. lists every file under `backups/`, and under `evidence/` (Watch's evidence copies, which many manifests name);
 *   2. keeps the newest KEEP complete backups and the newest one a restore drill proved (drill.ts `provenBackup`);
 *   3. retires only what is older than that drill-proven backup, at least GRACE_MS old and not kept: every file of an
 *      older backup folder, complete or not (its manifest first, so a folder cut at a bound reads as incomplete), and
 *      each evidence copy at least GRACE_MS old that no staying backup's manifest names. Without a drill-proven backup
 *      in the namespace nothing is retired: a copy is deleted only once a newer one is known to restore;
 *   4. writes those entries as a storage-cleanup-v1 manifest (at most cleanup.ts's MAX_ENTRIES and MAX_MANIFEST_BYTES,
 *      rooted at the kept manifests) at `.storage-cleanup/rolling-<time>.json` and starts the manifest cleanup: every
 *      root and entry is checked again, moved into the namespace's trash and deleted after the 14-day grace period.
 *
 * Nothing here deletes or moves an object; the cleanup does, under its own checks. Dropbox keeps the folders whose files
 * moved, and a listing counts them, so a plan then deletes the backup folders its listing showed without any file, by the
 * same rule as step 3 and at most EMPTIED_PER_PLAN of them. A plan cut at a bound is followed an
 * hour later, a failed one tried again an hour later, and a drill that proves another backup makes the next plan due at
 * once. Logs carry namespaces, counts and codes only. Kept free of `cloudflare:workers`, so Node tests and the retention
 * contract test import it.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import {
  MANIFEST_FORMAT,
  MANIFEST_PREFIX,
  MAX_ENTRIES,
  MAX_ENTRY_BYTES,
  MAX_MANIFEST_BYTES,
  MAX_ROOTS,
} from './cleanup.ts';
import type { Entry, Root } from './cleanup.ts';
import { readBounded, MANIFEST, MAX_MANIFEST_BYTES as MAX_BACKUP_MANIFEST_BYTES } from './drill.ts';
import { inTime, type Dropbox } from './dropbox.ts';
import { providerPath, providerRoot } from './keys.ts';
import { objectMetadata } from './objects.ts';
import type { ListedCopy } from './write-days.ts';
import { SIGNALS } from './signals.ts';
import { causeMetrics, type SignalFacts } from '@ziyixi/ops-kit';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Complete backups a namespace keeps at least, besides the drill-proven one. */
export const KEEP = 7;
/** A plan per namespace a day; a failed or cut one again an hour later. */
export const INTERVAL_MS = DAY_MS;
export const RETRY_MS = HOUR_MS;
/** Nothing younger than this is retired: a backup folder by its job start, an evidence copy by its upload. */
export const GRACE_MS = 2 * DAY_MS;
/** The KV key of the plans' state. */
export const RETENTION_KEY = 'copy_retention';
/** copy_retention_failed: a namespace whose plan failed this many times in a row (hourly retries, so about 3 hours). */
export const FAILED_ERRORS = 3;
/** Apps that retire their own copy (BackupObjects `retire`): Storage never plans their namespace. */
export const SELF_RETIRING: ReadonlySet<string> = new Set(['mail-hero']);
/** A listing reads at most this many entries a page, and this many pages. */
export const LIST_PAGE = 500;
export const LIST_PAGES = 40;
/** Most manifests a plan reads for their evidence (the staying backups: a month and a week of daily ones fit). */
export const MAX_EVIDENCE_READS = 60;
/** Emptied backup folders a plan deletes at most, one call each; the next plan takes the rest. */
export const EMPTIED_PER_PLAN = 20;
const BACKUPS = 'backups/';
const EVIDENCE = 'evidence/';
const FOLDER = /^backups\/(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z\/$/;
/** A manifest entry's JSON beyond its key, revision and hash: the field names, quotes and a size of up to 12 digits. */
const ENTRY_OVERHEAD = 96;

/** One file of a listing: its metadata, and when Dropbox last wrote it (milliseconds). */
export interface ListedFile {
  readonly key: string;
  readonly revision: string;
  readonly size_bytes: number;
  readonly content_hash: string;
  readonly modified_at: number;
}

/** Why a plan retires nothing: no complete backup, no drill passed yet, or the drill-proven backup is not there. */
export type Hold = 'no_backup' | 'no_proven' | 'proven_missing';

export interface RetentionInput {
  readonly namespace: string;
  /** Every file under `backups/`. */
  readonly backups: readonly ListedFile[];
  /** Every file under `evidence/`. */
  readonly evidence: readonly ListedFile[];
  /**
   * The evidence keys the manifests of every complete backup that stays name (`staying`); null when one could not be
   * read (then no evidence copy is retired).
   */
  readonly referenced: ReadonlySet<string> | null;
  /** The backup prefix the newest passed drill proved (`backups/<job start>/`), if any. */
  readonly proven: string | undefined;
  readonly now: number;
  readonly keep?: number;
}

export interface RetentionPlan {
  /** The kept backups' prefixes, newest first. */
  readonly kept: readonly string[];
  readonly roots: readonly Root[];
  readonly entries: readonly Entry[];
  /** The backup prefixes with at least one entry, oldest first. */
  readonly retired: readonly string[];
  /** Whether a bound left entries for the next plan. */
  readonly cut: boolean;
  readonly hold: Hold | null;
}

/** When a backup folder's job started, from its name; NaN for another name. */
export function folderTime(prefix: string): number {
  const match = FOLDER.exec(prefix);
  if (match === null) return Number.NaN;
  const [, year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second);
}

/** The files of each backup folder (`backups/<job start>/`) by prefix; files of other names are left out. */
export function folders(backups: readonly ListedFile[]): Map<string, ListedFile[]> {
  const byFolder = new Map<string, ListedFile[]>();
  for (const file of backups) {
    const end = file.key.indexOf('/', BACKUPS.length);
    const prefix = file.key.slice(0, end + 1);
    if (!file.key.startsWith(BACKUPS) || end < 0 || Number.isNaN(folderTime(prefix))) continue;
    byFolder.set(prefix, [...(byFolder.get(prefix) ?? []), file]);
  }
  return byFolder;
}

/** Each complete backup's UTC day, files and bytes, as write-days.ts keeps them. */
export function listedCopies(byFolder: ReadonlyMap<string, readonly ListedFile[]>): ListedCopy[] {
  return [...byFolder].flatMap(([prefix, files]) => {
    if (!files.some((file) => file.key === prefix + MANIFEST)) return [];
    const times = files.map((file) => file.modified_at).filter(Number.isFinite);
    return [
      {
        day: new Date(folderTime(prefix)).toISOString().slice(0, 10),
        objects: files.length,
        bytes: files.reduce((sum, file) => sum + file.size_bytes, 0),
        time: Math.max(0, ...times),
      },
    ];
  });
}

/** The kept backups: the newest `keep` complete ones and the drill-proven one, newest first; or why none is retired. */
export function keptBackups(
  byFolder: ReadonlyMap<string, readonly ListedFile[]>,
  proven: string | undefined,
  keep: number,
): { readonly kept: string[]; readonly hold: Hold | null } {
  const complete = [...byFolder]
    .filter(([prefix, files]) => files.some((file) => file.key === prefix + MANIFEST))
    .map(([prefix]) => prefix)
    .sort()
    .reverse();
  const kept = complete.slice(0, keep);
  if (proven !== undefined && complete.includes(proven) && !kept.includes(proven)) kept.push(proven);
  if (complete.length === 0) return { kept, hold: 'no_backup' };
  if (proven === undefined) return { kept, hold: 'no_proven' };
  return { kept, hold: complete.includes(proven) ? null : 'proven_missing' };
}

/**
 * The backup folders a plan may retire, oldest first: older than the drill-proven one, not kept and at least GRACE_MS
 * old; none without a proven backup.
 */
export function retiring(
  byFolder: ReadonlyMap<string, readonly ListedFile[]>,
  kept: readonly string[],
  proven: string | undefined,
  now: number,
): string[] {
  if (proven === undefined) return [];
  return [...byFolder.keys()]
    .filter((prefix) => prefix < proven && !kept.includes(prefix) && folderTime(prefix) <= now - GRACE_MS)
    .sort();
}

/** The complete backups that stay (kept, newer than the proven one or still in their grace period), newest first. */
export function staying(byFolder: ReadonlyMap<string, readonly ListedFile[]>, retired: readonly string[]): string[] {
  return [...byFolder]
    .filter(([prefix, files]) => !retired.includes(prefix) && files.some((file) => file.key === prefix + MANIFEST))
    .map(([prefix]) => prefix)
    .sort()
    .reverse();
}

/** Adds `files` to the entries while the bounds allow; answers how many fitted. */
export function take(entries: Entry[], files: readonly ListedFile[], budget: { bytes: number; json: number }): number {
  let taken = 0;
  for (const file of files) {
    const json = file.key.length + file.revision.length + file.content_hash.length + ENTRY_OVERHEAD;
    if (
      entries.length >= MAX_ENTRIES ||
      budget.bytes + file.size_bytes > MAX_ENTRY_BYTES ||
      budget.json + json > MAX_MANIFEST_BYTES
    )
      break;
    entries.push({
      key: file.key,
      revision: file.revision,
      size_bytes: file.size_bytes,
      content_hash: file.content_hash,
    });
    budget.bytes += file.size_bytes;
    budget.json += json;
    taken += 1;
  }
  return taken;
}

/** The plan for one namespace (file comment): what it keeps, the entries it retires within the bounds, and its roots. */
export function planRetention(input: RetentionInput): RetentionPlan {
  const keep = input.keep ?? KEEP;
  if (keep + 1 > MAX_ROOTS) throw new Error('keep_too_large');
  const byFolder = folders(input.backups);
  const { kept, hold } = keptBackups(byFolder, input.proven, keep);
  const roots = kept.flatMap((prefix) => {
    const manifest = byFolder.get(prefix)?.find((file) => file.key === prefix + MANIFEST);
    return manifest === undefined
      ? []
      : [{ namespace: input.namespace, key: manifest.key, revision: manifest.revision }];
  });
  const none = { kept, roots, entries: [], retired: [], cut: false, hold };
  if (hold !== null || input.proven === undefined) return none;
  const before = input.now - GRACE_MS;
  const old = retiring(byFolder, kept, input.proven, input.now);
  const entries: Entry[] = [];
  // The manifest's own fields, then each root's JSON: its namespace, key and revision with their names and quotes.
  const json = roots.reduce(
    (sum, root) => sum + root.namespace.length + root.key.length + root.revision.length + 48,
    512,
  );
  const budget = { bytes: 0, json };
  const retired: string[] = [];
  let cut = false;
  for (const prefix of old) {
    const files = [...(byFolder.get(prefix) ?? [])].sort(
      (a, b) => Number(b.key === prefix + MANIFEST) - Number(a.key === prefix + MANIFEST) || (a.key < b.key ? -1 : 1),
    );
    const taken = take(entries, files, budget);
    if (taken > 0) retired.push(prefix);
    if (taken < files.length) cut = true;
    if (cut) break;
  }
  if (!cut && input.referenced !== null) {
    const referenced = input.referenced;
    const unnamed = input.evidence
      .filter((file) => file.key.startsWith(EVIDENCE) && !referenced.has(file.key) && file.modified_at <= before)
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    cut = take(entries, unnamed, budget) < unnamed.length;
  }
  return { kept, roots, entries, retired, cut, hold };
}

/** The evidence keys a backup manifest names (`evidence.objects[].key` under `evidence/`); null when it is malformed. */
export function namedEvidence(manifest: Uint8Array): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(manifest));
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const section = (value as Record<string, unknown>).evidence;
  if (section === undefined) return [];
  if (typeof section !== 'object' || section === null) return null;
  const { root, objects } = section as Record<string, unknown>;
  if (root !== EVIDENCE || !Array.isArray(objects)) return null;
  const keys: string[] = [];
  for (const object of objects as unknown[]) {
    const key = (object as Record<string, unknown> | null)?.key;
    if (typeof key !== 'string' || key === '') return null;
    keys.push(EVIDENCE + key);
  }
  return keys;
}

/** The cleanup manifest's id for a plan at `now`: `rolling-<UTC time>`. */
export function manifestId(now: number): string {
  return 'rolling-' + new Date(now).toISOString().slice(0, 19).replaceAll(/[-:]/g, '').toLowerCase() + 'z';
}

/** The plan's storage-cleanup-v1 manifest, as cleanup.ts reads it. */
export function manifestBody(namespace: string, id: string, now: number, plan: RetentionPlan): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      format: MANIFEST_FORMAT,
      manifest_id: id,
      namespace,
      created_at: new Date(now).toISOString(),
      roots: plan.roots,
      entries: plan.entries,
    }),
  );
}

// ---- the Alarm's job ------------------------------------------------------------------------------------------------

/** One namespace's plans: when the next is due, and how the last one ended. */
export interface NamespaceRetention {
  due: number;
  at: number | null;
  /** The drill-proven backup the last plan went by: a drill proving another one makes the next plan due at once. */
  proven: string | null;
  code: string;
  retired: number;
  entries: number;
  errors: number;
}
export interface RetentionState {
  namespaces: Record<string, NamespaceRetention>;
}

type Kv = Pick<DurableObjectStorage['kv'], 'get' | 'put'>;

export interface RetentionDeps {
  readonly kv: Kv;
  readonly dropbox: Pick<Dropbox, 'json' | 'download'>;
  /** The namespaces Storage plans, each with the app its drill names it by. */
  readonly namespaces: ReadonlyMap<string, string>;
  /** The backup prefix the app's newest passed drill proved. */
  readonly proven: (app: string) => string | undefined;
  /** Creates the manifest at `key` in `namespace` (create-only) and counts its bytes. */
  readonly write: (namespace: string, key: string, body: Uint8Array) => Promise<void>;
  /** Starts the manifest cleanup of the manifest with this id, switching the namespace's cleanup on. Throws where none may
   * start any more (the namespace rests, or another batch runs): nothing leaves then, as after any failed plan. */
  readonly start: (namespace: string, id: string, now: number) => void;
  /** Told every backup folder a plan listed, by prefix: the days the copies arrived (write-days.ts). */
  readonly listed?: (namespace: string, folders: ReadonlyMap<string, readonly ListedFile[]>) => void;
  /** Another layout's planner for `namespace` (code-retention.ts for the code backup's); absent, the folders' one. */
  readonly planner?: (namespace: string) => Planner | undefined;
}

/** Plans one namespace at `now`: lists, plans, writes the manifest and starts its cleanup (planNamespace's shape). */
export type Planner = (deps: RetentionDeps, namespace: string, app: string, now: number) => Promise<RetentionPlan>;

const notFound = (error: unknown) => error instanceof RpcError && error.reason === 'NOT_FOUND';
const log = (fields: Record<string, unknown>) => {
  console.log(JSON.stringify({ event: 'copy_retention', ...fields }));
};

export function retentionState(kv: Pick<Kv, 'get'>): RetentionState {
  return kv.get<RetentionState>(RETENTION_KEY) ?? { namespaces: {} };
}

/** When `namespace`'s next plan is due: at once when never planned or a drill proved another backup since. */
function dueOf(state: RetentionState, namespace: string, proven: string | undefined, now: number): number {
  const last = state.namespaces[namespace];
  return last === undefined || last.proven !== (proven ?? null) ? Math.min(last?.due ?? now, now) : last.due;
}

/** When the next plan is due (`namespaces`: each planned namespace's app); Infinity without namespaces. */
export function retentionDue(
  state: RetentionState,
  namespaces: ReadonlyMap<string, string>,
  proven: (app: string) => string | undefined,
  now: number,
): number {
  let due = Infinity;
  for (const [namespace, app] of namespaces) due = Math.min(due, dueOf(state, namespace, proven(app), now));
  return due;
}

/**
 * Every file under `dir` (`backups` or `evidence`) of the namespace, through LIST_PAGES pages at most; the backup
 * folders the listing names, with files or without, go into `listed`.
 */
export async function listFiles(
  dropbox: Pick<Dropbox, 'json'>,
  namespace: string,
  dir: string,
  listed: string[] = [],
): Promise<ListedFile[]> {
  let answer: Record<string, unknown>;
  try {
    answer = await dropbox.json('files/list_folder', {
      path: providerRoot(namespace) + '/' + dir,
      recursive: true,
      include_deleted: false,
      limit: LIST_PAGE,
    });
  } catch (error) {
    if (notFound(error)) return [];
    throw error;
  }
  const files: ListedFile[] = [];
  for (let page = 1; ; page += 1) {
    if (!Array.isArray(answer.entries)) throw new Error('PROVIDER_RESPONSE_INVALID');
    for (const entry of answer.entries as Record<string, unknown>[]) {
      if (entry['.tag'] === 'folder' && typeof entry.path_display === 'string') {
        const prefix = entry.path_display.slice(providerRoot(namespace).length + 1) + '/';
        if (!Number.isNaN(folderTime(prefix))) listed.push(prefix);
      }
      if (entry['.tag'] !== 'file') continue;
      const object = objectMetadata(entry, namespace);
      const modified = Date.parse(typeof entry.server_modified === 'string' ? entry.server_modified : '');
      files.push({
        key: object.key,
        revision: object.revision,
        size_bytes: object.sizeBytes,
        content_hash: object.contentHash,
        // An unknown time counts as now: such a file is never old enough.
        modified_at: Number.isNaN(modified) ? Infinity : modified,
      });
    }
    if (answer.has_more !== true) return files;
    if (page >= LIST_PAGES) throw new Error('TOO_MANY_OBJECTS');
    answer = await dropbox.json('files/list_folder/continue', { cursor: answer.cursor });
  }
}

/** The evidence keys the manifests of `backups` name; null when one is missing, too large or malformed. */
async function referencedEvidence(
  deps: RetentionDeps,
  namespace: string,
  backups: readonly string[],
): Promise<Set<string> | null> {
  if (backups.length > MAX_EVIDENCE_READS) return null;
  const referenced = new Set<string>();
  for (const prefix of backups) {
    let download;
    try {
      download = await deps.dropbox.download(providerPath(namespace, prefix + MANIFEST), null);
    } catch (error) {
      if (notFound(error)) return null;
      throw error;
    }
    if (!download.response.ok || download.response.body === null) {
      await download.response.body?.cancel();
      return null;
    }
    const named = namedEvidence(
      await readBounded(inTime(download) as ReadableStream<Uint8Array>, MAX_BACKUP_MANIFEST_BYTES).catch(
        () => new Uint8Array(),
      ),
    );
    if (named === null) return null;
    for (const key of named) referenced.add(key);
  }
  return referenced;
}

/** Writes the plan's manifest and starts its cleanup, when it retires anything. */
export async function startPlan(
  deps: RetentionDeps,
  namespace: string,
  plan: RetentionPlan,
  now: number,
): Promise<void> {
  if (plan.entries.length === 0) return;
  const id = manifestId(now);
  await deps.write(namespace, MANIFEST_PREFIX + id + '.json', manifestBody(namespace, id, now, plan));
  deps.start(namespace, id, now);
}

/** Deletes the `emptied` backup folders, the oldest first; one that fails is left to the next plan. */
async function dropEmptied(deps: RetentionDeps, namespace: string, emptied: readonly string[]): Promise<void> {
  try {
    for (const prefix of emptied.slice(0, EMPTIED_PER_PLAN))
      await deps.dropbox.json('files/delete_v2', { path: providerPath(namespace, prefix.slice(0, -1)) });
  } catch (error) {
    log({ namespace, emptied: 'failed', error: error instanceof RpcError ? error.reason : 'INTERNAL' });
  }
}

/** One namespace's plan at `now`: lists, plans, writes the manifest and starts its cleanup. */
async function planNamespace(deps: RetentionDeps, namespace: string, app: string, now: number): Promise<RetentionPlan> {
  const listed: string[] = [];
  const backups = await listFiles(deps.dropbox, namespace, 'backups', listed);
  const evidence = await listFiles(deps.dropbox, namespace, 'evidence');
  const proven = deps.proven(app);
  const byFolder = folders(backups);
  deps.listed?.(namespace, byFolder);
  const { kept, hold } = keptBackups(byFolder, proven, KEEP);
  // Every complete backup that stays must keep the evidence its manifest names, not only the kept ones.
  const stays = staying(byFolder, retiring(byFolder, kept, proven, now));
  const referenced =
    hold === null && evidence.length > 0 ? await referencedEvidence(deps, namespace, stays) : new Set<string>();
  const plan = planRetention({ namespace, backups, evidence, referenced, proven, now });
  await startPlan(deps, namespace, plan, now);
  if (hold === null) {
    // Dropbox's paths are case-insensitive: a folder is empty only when no listed file lies in it in any spelling.
    const held = new Set(backups.map((file) => file.key.toLowerCase().split('/', 2).join('/') + '/'));
    const emptied = new Map(listed.filter((prefix) => !held.has(prefix.toLowerCase())).map((prefix) => [prefix, []]));
    await dropEmptied(deps, namespace, retiring(emptied, kept, proven, now));
  }
  return plan;
}

/** The plan of the namespace due first, if one is due at `now`; its outcome and next time go to RETENTION_KEY. */
export async function retentionStep(deps: RetentionDeps, now: number): Promise<void> {
  const state = retentionState(deps.kv);
  const dues = new Map(
    [...deps.namespaces].map(([name, app]) => [name, dueOf(state, name, deps.proven(app), now)] as const),
  );
  const namespace = [...dues]
    .filter(([, due]) => due <= now)
    .sort(([a, due], [b, other]) => due - other || (a < b ? -1 : 1))[0]?.[0];
  if (namespace === undefined) return;
  const app = deps.namespaces.get(namespace) ?? '';
  const last = state.namespaces[namespace];
  const proven = deps.proven(app) ?? null;
  try {
    const plan = await (deps.planner?.(namespace) ?? planNamespace)(deps, namespace, app, now);
    state.namespaces[namespace] = {
      due: now + (plan.cut ? RETRY_MS : INTERVAL_MS),
      at: now,
      proven,
      code: plan.hold ?? (plan.cut ? 'cut' : ''),
      retired: plan.retired.length,
      entries: plan.entries.length,
      errors: 0,
    };
    log({
      namespace,
      retired: plan.retired.length,
      entries: plan.entries.length,
      kept: plan.kept.length,
      hold: plan.hold,
    });
  } catch (error) {
    const code =
      error instanceof RpcError
        ? error.reason
        : error instanceof Error && /^[A-Z][A-Z_]{0,47}$/.test(error.message)
          ? error.message
          : 'INTERNAL';
    state.namespaces[namespace] = {
      due: now + RETRY_MS,
      at: last?.at ?? null,
      proven,
      code: code.toLowerCase(),
      retired: 0,
      entries: 0,
      errors: (last?.errors ?? 0) + 1,
    };
    log({ namespace, error: state.namespaces[namespace].code });
  }
  // Namespaces no longer planned are dropped, so the state stays as small as the list.
  const planned = Object.entries(state.namespaces).filter(([name]) => deps.namespaces.has(name));
  deps.kv.put(RETENTION_KEY, { namespaces: Object.fromEntries(planned) } satisfies RetentionState);
}

/**
 * ops-v1: copy_retention_failed while a planned namespace's plan failed FAILED_ERRORS times in a row (metric
 * `namespaces`, and why); a hold is no failure (restore_drill_stale reports a missing drill). Counter
 * `copy_retention_retired`: the copies the newest plans retired, all namespaces together.
 */
export function retentionOps(state: RetentionState | null) {
  const counters: Record<string, number> = {};
  const signals: SignalFacts<keyof typeof SIGNALS>[] = [];
  if (state === null) return { counters, signals };
  const all = Object.values(state.namespaces);
  counters.copy_retention_retired = all.reduce((sum, namespace) => sum + namespace.retired, 0);
  const failing = all.filter((namespace) => namespace.errors >= FAILED_ERRORS);
  if (failing.length > 0)
    signals.push({
      code: 'copy_retention_failed',
      metrics: { namespaces: failing.length, ...causeMetrics(failing.map(({ code }) => [code, 1])) },
    });
  return { counters, signals };
}
