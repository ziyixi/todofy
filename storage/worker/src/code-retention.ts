/**
 * Rolling retention of the code backup (docs/code-backup.md "Retention"), on copy-retention.ts's schedule and state.
 * The daily job writes each run into `backups/<month>/<job start>/`, complete once its `manifest.json` is there, and a
 * run's manifest names bundle parts in earlier run folders too (the week's full bundle under its incremental ones, or the
 * previous run's bundles when nothing changed), its GitHub records (an earlier run's when an export failed) and the
 * release assets under `assets/<sha256>`, which every run shares. Every run drills itself from Storage and, once that
 * passes, writes `drills/<year>/<job start>.json`. A plan:
 *
 *   1. lists every file under `backups/`, `assets/` and `drills/`;
 *   2. keeps the newest KEEP complete runs and the run the newest drill marker proved;
 *   3. reads the manifest of every complete run that stays (kept, newer than the proven one or in its grace period) and
 *      collects every key they name;
 *   4. retires, from each run folder older than the proven run, not kept and at least GRACE_MS old (its manifest
 *      first), every file no staying manifest names, and each asset at least GRACE_MS old that no staying manifest
 *      names. Without a drill marker, or with a staying manifest it cannot read, nothing is retired.
 *
 * The manifest cleanup does the rest under its own checks (copy-retention.ts). Drill markers stay. Kept free of
 * `cloudflare:workers`, so Node tests and the retention contract test import it.
 */
import { RpcError } from '@ziyixi/proto/rpc-status';
import { MAX_ROOTS, type Entry } from './cleanup.ts';
import { CODE_NAMESPACE } from './code-backup.ts';
import {
  GRACE_MS,
  KEEP,
  keptBackups,
  listFiles,
  MAX_EVIDENCE_READS,
  startPlan,
  staying,
  take,
  type ListedFile,
  type Planner,
  type RetentionDeps,
  type RetentionPlan,
} from './copy-retention.ts';
import { MANIFEST, MAX_MANIFEST_BYTES, readBounded } from './drill.ts';
import { inTime } from './dropbox.ts';
import { providerPath } from './keys.ts';

const RUN = /^backups\/(\d{4})-(\d{2})\/(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})Z\/$/;
const DRILL = /^drills\/\d{4}\/((\d{4})-(\d{2})-\d{2}T\d{6}Z)\.json$/;
const ASSETS = 'assets/';
/** The code backup's manifest format (tools/code-backup/restore.py FORMAT). */
export const CODE_FORMAT = 'code-backup-v1';
/** A manifest entry's JSON beyond its key, revision and hash (copy-retention.ts counts the same way). */
const ROOT_OVERHEAD = 48;

export interface CodeInput {
  readonly namespace: string;
  /** Every file under `backups/`. */
  readonly backups: readonly ListedFile[];
  /** Every file under `assets/`. */
  readonly assets: readonly ListedFile[];
  /** Every file under `drills/`. */
  readonly drills: readonly ListedFile[];
  /** Every key the manifests of the staying runs (`codeStaying`) name. */
  readonly referenced: ReadonlySet<string>;
  readonly now: number;
  readonly keep?: number;
}

/** When a run's job started, from its folder (`backups/<month>/<job start>/`); NaN for another name. */
export function runTime(prefix: string): number {
  const match = RUN.exec(prefix);
  if (match === null || match[1] !== match[3] || match[2] !== match[4]) return Number.NaN;
  const [, , , year, month, day, hour, minute, second] = match.map(Number);
  return Date.UTC(year ?? 0, (month ?? 1) - 1, day, hour, minute, second);
}

/** The files of each run folder by prefix; files of other names are left out. */
export function runs(backups: readonly ListedFile[]): Map<string, ListedFile[]> {
  const byRun = new Map<string, ListedFile[]>();
  for (const file of backups) {
    const parts = file.key.split('/');
    if (parts.length < 4) continue;
    const prefix = parts.slice(0, 3).join('/') + '/';
    if (Number.isNaN(runTime(prefix))) continue;
    byRun.set(prefix, [...(byRun.get(prefix) ?? []), file]);
  }
  return byRun;
}

/** The run the newest drill marker proved (`backups/<month>/<job start>/`), if any marker is there. */
export function provenRun(drills: readonly ListedFile[]): string | undefined {
  const proven = drills
    .map((file) => DRILL.exec(file.key))
    .filter((match) => match !== null)
    .map(([, stamp = '', year = '', month = '']) => `backups/${year}-${month}/${stamp}/`)
    .sort();
  return proven.at(-1);
}

/** The run folders a plan may retire, oldest first: older than the proven run, not kept and at least GRACE_MS old. */
export function retiringRuns(
  byRun: ReadonlyMap<string, readonly ListedFile[]>,
  kept: readonly string[],
  proven: string | undefined,
  now: number,
): string[] {
  if (proven === undefined) return [];
  return [...byRun.keys()]
    .filter((prefix) => prefix < proven && !kept.includes(prefix) && runTime(prefix) <= now - GRACE_MS)
    .sort();
}

/** The complete runs whose manifests a plan must read (all that stay), newest first, with what it keeps. */
export function codeStaying(input: Omit<CodeInput, 'referenced'>): {
  readonly kept: readonly string[];
  readonly staying: readonly string[];
  readonly hold: RetentionPlan['hold'];
} {
  const byRun = runs(input.backups);
  const proven = provenRun(input.drills);
  const { kept, hold } = keptBackups(byRun, proven, input.keep ?? KEEP);
  return { kept, staying: staying(byRun, retiringRuns(byRun, kept, proven, input.now)), hold };
}

/** The plan for the code backup's namespace (file comment): what it keeps, the entries it retires, and its roots. */
export function planCode(input: CodeInput): RetentionPlan {
  const keep = input.keep ?? KEEP;
  if (keep + 1 > MAX_ROOTS) throw new Error('keep_too_large');
  const byRun = runs(input.backups);
  const proven = provenRun(input.drills);
  const { kept, hold } = keptBackups(byRun, proven, keep);
  const roots = kept.flatMap((prefix) => {
    const manifest = byRun.get(prefix)?.find((file) => file.key === prefix + MANIFEST);
    return manifest === undefined
      ? []
      : [{ namespace: input.namespace, key: manifest.key, revision: manifest.revision }];
  });
  const none = { kept, roots, entries: [], retired: [], cut: false, hold };
  if (hold !== null || proven === undefined) return none;
  const named = (file: ListedFile) => input.referenced.has(file.key);
  const entries: Entry[] = [];
  const json = roots.reduce(
    (sum, root) => sum + root.namespace.length + root.key.length + root.revision.length + ROOT_OVERHEAD,
    512,
  );
  const budget = { bytes: 0, json };
  const retired: string[] = [];
  let cut = false;
  for (const prefix of retiringRuns(byRun, kept, proven, input.now)) {
    const files = (byRun.get(prefix) ?? [])
      .filter((file) => !named(file))
      .sort(
        (a, b) => Number(b.key === prefix + MANIFEST) - Number(a.key === prefix + MANIFEST) || (a.key < b.key ? -1 : 1),
      );
    const taken = take(entries, files, budget);
    if (taken > 0) retired.push(prefix);
    if (taken < files.length) {
      cut = true;
      break;
    }
  }
  if (!cut) {
    const before = input.now - GRACE_MS;
    const unnamed = input.assets
      .filter((file) => file.key.startsWith(ASSETS) && !named(file) && file.modified_at <= before)
      .sort((a, b) => (a.key < b.key ? -1 : 1));
    cut = take(entries, unnamed, budget) < unnamed.length;
  }
  return { kept, roots, entries, retired, cut, hold };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The key of a `{key, bytes, sha256}` file the manifest names; null when it is malformed. */
function fileKey(value: unknown): string | null {
  return isRecord(value) && typeof value.key === 'string' && value.key !== '' ? value.key : null;
}

/** The keys a repository entry names: its bundles' parts and its GitHub records; null when it is malformed. */
function repositoryKeys(entry: unknown): string[] | null {
  if (!isRecord(entry) || !Array.isArray(entry.bundles) || entry.bundles.length === 0) return null;
  const keys: (string | null)[] = [];
  for (const bundle of entry.bundles as unknown[]) {
    if (!isRecord(bundle) || !Array.isArray(bundle.parts) || bundle.parts.length === 0) return null;
    keys.push(...(bundle.parts as unknown[]).map(fileKey));
  }
  if (entry.metadata !== undefined && entry.metadata !== null) keys.push(fileKey(entry.metadata));
  return keys.every((key) => key !== null) ? keys : null;
}

/** Every key a run's manifest names (bundle parts, GitHub records, assets); null when it is malformed. */
export function namedKeys(manifest: Uint8Array): string[] | null {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder().decode(manifest));
  } catch {
    return null;
  }
  if (!isRecord(value) || value.format !== CODE_FORMAT) return null;
  const { repositories, assets = [] } = value;
  if (!Array.isArray(repositories) || repositories.length === 0 || !Array.isArray(assets)) return null;
  const keys: string[] = [];
  for (const entry of repositories as unknown[]) {
    const named = repositoryKeys(entry);
    if (named === null) return null;
    keys.push(...named);
  }
  for (const asset of assets as unknown[]) {
    const key = fileKey(asset);
    if (key === null) return null;
    keys.push(key);
  }
  return keys;
}

const notFound = (error: unknown) => error instanceof RpcError && error.reason === 'NOT_FOUND';

/** Every key the manifests of `prefixes` name; throws MANIFEST_UNREADABLE when one is missing, too large or malformed. */
async function referencedKeys(deps: RetentionDeps, namespace: string, prefixes: readonly string[]) {
  if (prefixes.length > MAX_EVIDENCE_READS) throw new Error('TOO_MANY_BACKUPS');
  const referenced = new Set<string>();
  for (const prefix of prefixes) {
    let download;
    try {
      download = await deps.dropbox.download(providerPath(namespace, prefix + MANIFEST), null);
    } catch (error) {
      if (notFound(error)) throw new Error('MANIFEST_UNREADABLE', { cause: error });
      throw error;
    }
    if (!download.response.ok || download.response.body === null) {
      await download.response.body?.cancel();
      throw new Error('MANIFEST_UNREADABLE');
    }
    const named = namedKeys(
      await readBounded(inTime(download) as ReadableStream<Uint8Array>, MAX_MANIFEST_BYTES).catch(
        () => new Uint8Array(),
      ),
    );
    if (named === null) throw new Error('MANIFEST_UNREADABLE');
    for (const key of named) referenced.add(key);
  }
  return referenced;
}

/** The code backup's plan at `now` (copy-retention.ts Planner): lists, reads, plans, writes and starts its cleanup. */
export const planCodeNamespace: Planner = async (deps, namespace, _app, now) => {
  const backups = await listFiles(deps.dropbox, namespace, 'backups');
  const assets = await listFiles(deps.dropbox, namespace, 'assets');
  const drills = await listFiles(deps.dropbox, namespace, 'drills');
  const { staying: stays, hold } = codeStaying({ namespace, backups, assets, drills, now });
  const referenced = hold === null ? await referencedKeys(deps, namespace, stays) : new Set<string>();
  const plan = planCode({ namespace, backups, assets, drills, referenced, now });
  await startPlan(deps, namespace, plan, now);
  return plan;
};

/** The planner of `namespace` when it is the code backup's (RetentionDeps.planner). */
export function codePlanner(namespace: string): Planner | undefined {
  return namespace === CODE_NAMESPACE ? planCodeNamespace : undefined;
}
