/**
 * contracts/backup-retention-v1's cases for a backup cleanup's own test. Lean exports the scenes (copies, which are
 * complete, which a drill proved) and, per keep, the copies a cleanup may delete; a test lays each scene out the way its
 * application stores backups, runs its real cleanup and reports the copies it deleted. `checkCases` judges them, so the
 * rule lives in Lean alone. `prefixBackups` covers the layout most cleanups share: one prefix per backup under a root,
 * complete once its manifest object exists. Node builtins only; synthetic objects only.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** One copy of a scene; `id` orders copies by age (a larger id is newer). */
export interface CaseCopy {
  readonly id: number;
  readonly day: number;
  /** 0, or 1 for a second job the same day. */
  readonly seq: number;
  readonly complete: boolean;
  readonly proven: boolean;
}

export interface Scene {
  readonly id: number;
  /** The backup that just completed: the cleanup runs after it. */
  readonly current: CaseCopy;
  /** Every copy, the current one first. */
  readonly copies: readonly CaseCopy[];
  /** The copy the drill record names (the newest a drill proved), or null before any drill passed. */
  readonly proven: CaseCopy | null;
}

/** A cleanup's entry in contracts/backup-retention-v1/implementations.json. */
export interface Cleanup {
  readonly id: string;
  readonly keep: number;
  /** It counts days, not copies: the newest complete copy of a day stands for it (keep `7d` in the cases). */
  readonly by_day?: boolean;
  readonly pins_proven: boolean;
  readonly source: string;
  readonly function: string;
}

interface RawCase {
  readonly id: number;
  readonly copies: readonly (readonly [number, number, number, number, number])[];
  readonly proven: number | null;
  readonly may_delete: Readonly<Record<string, readonly number[]>>;
  readonly may_delete_pinned: Readonly<Record<string, readonly number[]>>;
}

interface Cases {
  readonly contract: string;
  /** The SHA-256 of the BackupRetention.lean the cases came from. */
  readonly statement: string;
  readonly keeps: readonly string[];
  readonly cases: readonly RawCase[];
}

const DAY_MS = 86_400_000;
// Path strings, not URLs: an application's own tsc sees the Workers' global URL type, which node:fs does not take.
const path = (relative: string): string => fileURLToPath(new URL(`../../${relative}`, import.meta.url).href);
const read = (name: string): unknown => JSON.parse(readFileSync(path(`contracts/backup-retention-v1/${name}`), 'utf8'));

/**
 * The cases: beside the registry, where Bazel puts them for a test. An application's own test run outside Bazel reads
 * the last `bazel build //contracts/backup-retention-v1:cases` instead (README), and only while its `statement` is the
 * SHA-256 of today's BackupRetention.lean, so it never judges a cleanup by an older contract.
 */
function readCases(): Cases {
  if (existsSync(path('contracts/backup-retention-v1/cases.json'))) return read('cases.json') as Cases;
  const built = path('bazel-bin/contracts/backup-retention-v1/cases.json');
  if (!existsSync(built)) throw new Error('no cases.json: run bazel build //contracts/backup-retention-v1:cases');
  const cases = JSON.parse(readFileSync(built, 'utf8')) as Cases;
  const lean = createHash('sha256')
    .update(readFileSync(path('contracts/backup-retention-v1/BackupRetention.lean')))
    .digest('hex');
  if (cases.statement !== lean)
    throw new Error('bazel-bin cases.json is stale: build //contracts/backup-retention-v1:cases');
  return cases;
}

const raw = readCases();

/** The cleanup's keep as the cases name it: `7`, or `7d` for one that counts days. */
const keepName = (entry: Cleanup) => `${String(entry.keep)}${entry.by_day === true ? 'd' : ''}`;
const cleanups = (read('implementations.json') as { cleanups: Cleanup[] }).cleanups;

/** The cleanup's registry entry; throws when it is not registered or its keep has no cases. */
export function cleanup(id: string): Cleanup {
  const entry = cleanups.find((c) => c.id === id);
  if (entry === undefined) throw new Error(`${id} is not in implementations.json`);
  if (raw.contract !== 'backup-retention-v1') throw new Error(`cases.json is ${raw.contract}`);
  if (!raw.keeps.includes(keepName(entry))) throw new Error(`no cases for keep ${keepName(entry)}`);
  return entry;
}

function scene(c: RawCase): Scene {
  const copies = c.copies.map(([id, day, seq, complete, proven]) => ({
    id,
    day,
    seq,
    complete: complete === 1,
    proven: proven === 1,
  }));
  const current = copies[0];
  if (current === undefined) throw new Error(`case ${String(c.id)} has no copies`);
  return { id: c.id, current, copies, proven: copies.find((copy) => copy.id === c.proven) ?? null };
}

/** When a copy's job started: `day` days after 2026-01-01 at 05:23 UTC, an hour later for a second job that day. */
export function copyTime(copy: CaseCopy): Date {
  return new Date(Date.UTC(2026, 0, 1, 5, 23) + copy.day * DAY_MS + copy.seq * 3_600_000);
}

/** `<root>YYYY-MM-DDTHHMMSSZ/`, the job's start: the prefix the shared backup layout uses. */
export function copyPrefix(copy: CaseCopy, root = 'backups/'): string {
  return `${root}${copyTime(copy).toISOString().slice(0, 19).replaceAll(':', '')}Z/`;
}

/**
 * Runs `deleted` (the copies the cleanup deleted, by id) on every case and answers the deletions the contract does not
 * allow for the cleanup's keep, one line per case (empty when it holds). A cleanup that pins its drill-proven copy is
 * judged by the pinned lists.
 */
export async function checkCases(
  entry: Cleanup,
  deleted: (scene: Scene) => Promise<Iterable<number>>,
): Promise<string[]> {
  if (raw.cases.length < 400) throw new Error(`only ${String(raw.cases.length)} cases`);
  const wrong: string[] = [];
  for (const c of raw.cases) {
    const allowed = new Set((entry.pins_proven ? c.may_delete_pinned : c.may_delete)[keepName(entry)]);
    const outside = [...(await deleted(scene(c)))].filter((id) => !allowed.has(id));
    if (outside.length > 0) wrong.push(`case ${String(c.id)}: deletes ${outside.join(', ')}`);
  }
  return wrong;
}

interface Stored {
  readonly value: string;
  readonly customMetadata?: Record<string, string>;
}

/** R2 in memory, as the cleanups read it: put, head, get, list (prefix, delimiter, custom metadata) and delete. */
export class CaseBucket {
  readonly objects = new Map<string, Stored>();

  readonly bucket = {
    put: (key: string, value: string, options: { customMetadata?: Record<string, string> } = {}) => {
      this.objects.set(key, { value, ...(options.customMetadata ? { customMetadata: options.customMetadata } : {}) });
      return Promise.resolve({ key });
    },
    head: (key: string) => {
      const object = this.objects.get(key);
      return Promise.resolve(object ? { key, customMetadata: object.customMetadata ?? {} } : null);
    },
    get: (key: string) => {
      const object = this.objects.get(key);
      if (!object) return Promise.resolve(null);
      return Promise.resolve({
        key,
        customMetadata: object.customMetadata ?? {},
        text: () => Promise.resolve(object.value),
        json: () => Promise.resolve(JSON.parse(object.value) as unknown),
      });
    },
    list: ({ prefix = '', delimiter }: { prefix?: string; delimiter?: string }) => {
      const keys = [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
      const delimited = new Set<string>();
      const objects = [];
      for (const key of keys) {
        const end = delimiter === undefined ? -1 : key.indexOf(delimiter, prefix.length);
        if (end >= 0) delimited.add(key.slice(0, end + 1));
        else objects.push({ key, customMetadata: this.objects.get(key)?.customMetadata ?? {} });
      }
      return Promise.resolve({ objects, delimitedPrefixes: [...delimited], truncated: false });
    },
    delete: (keys: string | string[]) => {
      for (const key of typeof keys === 'string' ? [keys] : keys) this.objects.delete(key);
      return Promise.resolve();
    },
  };
}

/**
 * For a cleanup over the shared layout: each copy is `<root><start>/` with a part, complete once `<prefix><manifest>`
 * exists (`manifestBody`, with `metadata` on it, e.g. a scheduled trigger). `run` gets the bucket, the current copy's prefix and the
 * proven copy's prefix (or undefined); the copies whose prefix has no object left are the deleted ones.
 */
export function prefixBackups(
  entry: Cleanup,
  options: {
    readonly root?: string;
    readonly manifest?: string;
    readonly metadata?: Record<string, string>;
    /** The manifest's bytes ('{}' by default), for a cleanup that reads it. */
    readonly manifestBody?: string;
    /** The bucket is R2's shape for what cleanups call: pass it as the cleanup's R2Bucket. */
    readonly run: (bucket: CaseBucket['bucket'], current: string, proven: string | undefined) => Promise<unknown>;
  },
): Promise<string[]> {
  const root = options.root ?? 'backups/';
  const manifest = options.manifest ?? 'manifest.json';
  return checkCases(entry, async (s) => {
    const store = new CaseBucket();
    for (const copy of s.copies) {
      const prefix = copyPrefix(copy, root);
      await store.bucket.put(`${prefix}tables/a/00001.ndjson.gz`, 'x');
      if (copy.complete)
        await store.bucket.put(prefix + manifest, options.manifestBody ?? '{}', {
          customMetadata: options.metadata ?? {},
        });
    }
    await options.run(
      store.bucket,
      copyPrefix(s.current, root),
      s.proven === null ? undefined : copyPrefix(s.proven, root),
    );
    const left = [...store.objects.keys()];
    return s.copies.filter((copy) => !left.some((key) => key.startsWith(copyPrefix(copy, root)))).map((c) => c.id);
  });
}
