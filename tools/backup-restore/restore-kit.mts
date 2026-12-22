/**
 * The steps that the apps' owner-run backup tools (`<app>/tools/backup-restore.ts`) take in the same way: reading
 * options, running the app's own wrangler against R2 or a restore target's D1, keeping downloads and outputs owner-only
 * and outside the repository, choosing the backup to fetch, checking a download's gzip NDJSON parts against the
 * manifest, writing D1 INSERT values, the restore target's wrangler config, and the `download` and `config` commands
 * of the D1 apps' tools. Each tool keeps what is its own: its manifest's shape and format, the order and rules of its
 * restore, and its other commands.
 *
 * Errors the owner should read are `RestoreError`s: their message is printed after `FAIL:`. Nothing here prints row
 * content. wrangler's own output is echoed only when a command against a local target (`--local`, a rehearsal or a
 * test) failed: the end of its standard error, which names no account; a remote target's output is never echoed.
 * Node built-ins only.
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

export class RestoreError extends Error {}

/** A scheduled backup's prefix: the job's start, to the second. */
export const BACKUP_PREFIX = /^backups\/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z\/$/;
/** D1 refuses a longer statement. */
export const MAX_STATEMENT_BYTES = 90_000;
const BUCKET_NAME = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const D1_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The value after `name` in `args`, or undefined. */
export function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
}

/** The value after `name`, which `command` needs. */
export function required(args: readonly string[], command: string, name: string): string {
  const value = option(args, name);
  if (!value) throw new RestoreError(`${command} needs ${name}`);
  return value;
}

export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** A key that stays inside its directory: not empty or absolute, no `..` segment, no backslash. */
export function safeKey(key: unknown): key is string {
  return (
    typeof key === 'string' &&
    key !== '' &&
    !key.startsWith('/') &&
    !key.split('/').includes('..') &&
    !key.includes('\\')
  );
}

/** `--bucket`, or `fallback`: an R2 bucket name either way. */
export function bucketOf(args: readonly string[], fallback?: string): string {
  const bucket = option(args, '--bucket') ?? fallback;
  if (bucket === undefined || !BUCKET_NAME.test(bucket)) throw new RestoreError('--bucket is not a bucket name');
  return bucket;
}

export interface Wrangler {
  /** `--remote`, or `--local` with `--persist-to <dir>` when given. */
  target: string[];
  /**
   * Runs wrangler with `operation` in the app's directory and gives its standard output; `failure` when it fails, after
   * printing the end of a local target's standard error unless `quiet` (a failure that is an answer, like a missing key).
   */
  run(operation: readonly string[], failure: string, quiet?: boolean): string;
}

/** How much of a failed local wrangler's standard error is printed: its end, where wrangler puts the error. */
const LOCAL_STDERR_CHARS = 2000;
const TERMINAL_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** The end of a failed command's standard error, without terminal colours ('' when there is none). */
export function stderrTail(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === 'string' ? stderr.replace(TERMINAL_COLOUR, '').trim().slice(-LOCAL_STDERR_CHARS) : '';
}

/** The app's own wrangler (`<app>/worker/node_modules/.bin/wrangler`), or the command line `--wrangler` gives. */
export function wranglerOf(app: string, args: readonly string[]): Wrangler {
  const fallback = resolve(app, 'worker/node_modules/.bin/wrangler');
  const [command = fallback, ...prefix] = (option(args, '--wrangler') ?? fallback).split(/\s+/);
  const target = args.includes('--remote') ? ['--remote'] : ['--local'];
  const persist = option(args, '--persist-to');
  if (persist) target.push('--persist-to', persist);
  const local = target[0] === '--local';
  const run = (operation: readonly string[], failure: string, quiet = false): string => {
    try {
      return execFileSync(command, [...prefix, ...operation], {
        cwd: app,
        encoding: 'utf8',
        env: { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false' },
        maxBuffer: 256 << 20,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // A local target's wrangler names no account: its error is what makes a failed rehearsal (or test) readable.
      const tail = local && !quiet ? stderrTail(error) : '';
      if (tail) process.stderr.write(`wrangler (local) said:\n${tail}\n`);
      throw new RestoreError(failure);
    }
  };
  return { target, run };
}

export interface Bucket {
  name: string;
  /** The object `key` into the owner-only file `path`. */
  get(key: string, path: string): void;
  put(key: string, path: string, type: string): void;
  /** Whether `key` is there, read through the scratch file `scratch`, which is gone afterwards. */
  has(key: string, scratch: string): boolean;
}

/** The R2 bucket `name` through the app's wrangler (`wranglerOf`). */
export function bucketThrough(app: string, args: readonly string[], name: string): Bucket {
  const { run, target } = wranglerOf(app, args);
  const download = (key: string, path: string, quiet: boolean) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    run(
      ['r2', 'object', 'get', `${name}/${key}`, '--file', path, ...target],
      `wrangler r2 object get failed: ${key}`,
      quiet,
    );
    chmodSync(path, 0o600);
  };
  const get = (key: string, path: string) => download(key, path, false);
  const put = (key: string, path: string, type: string) => {
    run(
      ['r2', 'object', 'put', `${name}/${key}`, '--file', path, '--content-type', type, ...target],
      `wrangler r2 object put failed: ${key}`,
    );
  };
  const has = (key: string, scratch: string) => {
    rmSync(scratch, { force: true });
    try {
      download(key, scratch, true);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(scratch, { force: true });
    }
  };
  return { name, get, put, has };
}

/** The app a tool belongs to: the parent of the tool's directory (`url` is its import.meta.url, `<app>/tools/`). */
export function appDirectory(url: string): string {
  return resolve(dirname(fileURLToPath(url)), '..');
}

/** Whether `path` (resolved) is the repository that holds `app`, or inside it. */
export function insideRepository(app: string, path: string): boolean {
  const rel = relative(realpathSync(resolve(app, '..')), path);
  return !rel || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `path`, resolved through its parent's links, never inside the repository (`what` names it in the refusal). */
function outside(app: string, path: string, what: string): string {
  const target = resolve(realpathSync(dirname(resolve(path))), basename(resolve(path)));
  if (insideRepository(app, target)) throw new RestoreError(`the ${what} is inside the repository`);
  return target;
}

/** A download directory: owner-only, never inside the repository (it holds the owner's data). */
export function privateDirectory(app: string, path: string): string {
  const root = outside(app, path, 'download directory');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
}

/** `text` into a new owner-only file outside the repository; an existing file is never overwritten. */
export async function privateText(app: string, output: string, text: string): Promise<void> {
  const target = outside(app, output, 'output');
  let file: FileHandle;
  try {
    file = await open(target, 'wx', 0o600);
  } catch {
    throw new RestoreError('the output exists or cannot be created; nothing was written');
  }
  try {
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}

/**
 * The backup a download fetches: `--backup <prefix>`, or the one the bucket's latest.json names (fetched into
 * `root/latest.json`), with one final slash. `pattern` is the app's prefixes; `example` shows one in the refusal.
 */
export function chosenBackup(
  args: readonly string[],
  root: string,
  bucket: Bucket,
  pattern = BACKUP_PREFIX,
  example = 'backups/2026-10-28T052300Z/',
): string {
  let backup = option(args, '--backup');
  if (backup === undefined) {
    bucket.get('latest.json', resolve(root, 'latest.json'));
    let latest: { key?: unknown };
    try {
      latest = JSON.parse(readFileSync(resolve(root, 'latest.json'), 'utf8')) as { key?: unknown };
    } catch {
      throw new RestoreError('latest.json is not JSON');
    }
    backup = String(latest.key);
  }
  backup = `${backup.replace(/\/+$/, '')}/`;
  if (!pattern.test(backup)) throw new RestoreError(`the backup is not a prefix like ${example}`);
  return backup;
}

/** Every part key of a backup under `backup` into `root/parts/<key>`, owner-only. */
export function fetchParts(bucket: Bucket, root: string, backup: string, keys: Iterable<string>): void {
  for (const key of keys) {
    if (!safeKey(key) || !key.startsWith(backup)) throw new RestoreError('a part key leaves the backup');
    bucket.get(key, resolve(root, 'parts', key));
  }
}

/** A manifest's entry for one gzip NDJSON part. */
export interface PartEntry {
  key: string;
  rows: number;
  sha256: string;
}

/** A table (or another family of rows, such as KV keys) as a manifest lists it. */
export interface Family {
  name: string;
  /** Values in each row. */
  width: number;
  rows: number;
  parts: readonly PartEntry[];
}

/** A download's `manifest.json`, parsed. */
export function readManifestFile(root: string): unknown {
  try {
    return JSON.parse(readFileSync(resolve(root, 'manifest.json'), 'utf8')) as unknown;
  } catch {
    throw new RestoreError('manifest.json: missing or not JSON');
  }
}

/**
 * A family's rows from a download (`root/parts/<key>`), checked against the manifest: every part there, of its
 * SHA-256, readable UTF-8 gzip NDJSON of its number of rows, each row an array of `width` values that `value` accepts,
 * and the parts' rows the family's. With `within`, every key starts with it (the backup's prefix).
 */
export function familyRows(
  root: string,
  family: Family,
  { within, value }: { within?: string; value?: (value: unknown) => boolean } = {},
): unknown[][] {
  const rows: unknown[][] = [];
  for (const part of family.parts) {
    if (!safeKey(part.key)) throw new RestoreError('a part key leaves the download directory');
    if (within !== undefined && !part.key.startsWith(within)) throw new RestoreError('a part key leaves the backup');
    let data: Buffer;
    try {
      data = readFileSync(resolve(root, 'parts', part.key));
    } catch {
      throw new RestoreError(`${part.key}: missing`);
    }
    if (sha256(data) !== part.sha256) throw new RestoreError(`${part.key}: SHA-256 differs from the manifest`);
    let lines: unknown[];
    try {
      lines = new TextDecoder('utf-8', { fatal: true })
        .decode(gunzipSync(data))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown);
    } catch {
      throw new RestoreError(`${part.key}: not a readable gzip NDJSON part`);
    }
    if (lines.length !== part.rows)
      throw new RestoreError(`${part.key}: ${String(lines.length)} rows, manifest says ${String(part.rows)}`);
    for (const line of lines) {
      if (!Array.isArray(line) || line.length !== family.width || (value && !line.every(value)))
        throw new RestoreError(`${part.key}: a row does not match the manifest's columns`);
      rows.push(line);
    }
  }
  if (rows.length !== family.rows)
    throw new RestoreError(
      `${family.name}: parts hold ${String(rows.length)} rows, manifest says ${String(family.rows)}`,
    );
  return rows;
}

/** A D1 SQL literal: NULL, a finite number or a string (a NUL inside kept through a blob cast). */
export function sqlLiteral(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') throw new RestoreError(`unsupported value type ${typeof value}`);
  // A NUL would end the statement in SQLite's tokenizer; a blob cast keeps it.
  if (value.includes('\0')) return `CAST(X'${Buffer.from(value).toString('hex')}' AS TEXT)`;
  return `'${value.replaceAll("'", "''")}'`;
}

/** The production database's account, name and id, from the app's committed wrangler.toml (its DB binding). */
function production(app: string) {
  const path = resolve(app, 'wrangler.toml');
  const config = readFileSync(path, 'utf8');
  const account = /^account_id\s*=\s*"([0-9a-f]{32})"/m.exec(config)?.[1];
  const block = config.split('[[d1_databases]]')[1]?.split('\n[')[0] ?? '';
  const name = /^database_name\s*=\s*"([^"]+)"/m.exec(block)?.[1];
  const id = /^database_id\s*=\s*"([^"]+)"/m.exec(block)?.[1];
  if (!account || !name || !id || !/^binding\s*=\s*"DB"/m.test(block))
    throw new RestoreError(`${path} has no account_id or DB database`);
  return { account, name, id };
}

/**
 * A restore target's wrangler config for the app's D1: only the new database (`name`, `id`) as DB and this checkout's
 * `<app>/migrations`. It refuses the production database's id or name. It has no Worker, so nothing can be deployed
 * with it.
 */
export function restoreConfig(app: string, name: string, id: string): string {
  const live = production(app);
  const database = id.trim().toLowerCase();
  if (!D1_ID.test(database))
    throw new RestoreError('--database-id is not a D1 database id (a UUID, from `wrangler d1 create`)');
  if (database === live.id || name === live.name)
    throw new RestoreError('that is the production database: restore only into a new, empty one');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name))
    throw new RestoreError("--database-name must be the new database's name");
  const tool = basename(app);
  return [
    `# The restore target of ${tool}/tools/backup-restore.ts config (${tool}/docs/backup.md). Only for \`wrangler d1`,
    '# migrations apply`, `d1 execute` and `backup-restore.ts verify`; it has no Worker, so nothing can be deployed',
    '# with it. Never commit it; delete it after the restore.',
    `account_id = ${JSON.stringify(live.account)}`,
    '',
    '[[d1_databases]]',
    'binding = "DB"',
    `database_name = ${JSON.stringify(name)}`,
    `database_id = ${JSON.stringify(database)}`,
    `migrations_dir = ${JSON.stringify(resolve(app, 'migrations'))}`,
    '',
  ].join('\n');
}

/** One query against the restore target (`--config`) through `wrangler d1 execute --json`: its rows. */
export function d1Query(app: string, args: readonly string[], sql: string): Record<string, unknown>[] {
  const config = option(args, '--config');
  if (!config) throw new RestoreError('verify needs --config (the restore target)');
  const { run, target } = wranglerOf(app, args);
  const output = run(
    ['d1', 'execute', 'DB', '--json', '--config', config, ...target, '--command', sql],
    'wrangler d1 execute failed',
  );
  let rows: unknown;
  try {
    rows = (JSON.parse(output) as { results?: unknown }[])[0]?.results;
  } catch {
    rows = undefined;
  }
  if (!Array.isArray(rows)) throw new RestoreError('wrangler returned an unexpected result shape');
  return rows as Record<string, unknown>[];
}

/** One table of a manifest's section as `download` reads it. */
interface D1Entry {
  name: string;
  rows: number;
  parts: readonly PartEntry[];
}
/** A D1 app's section of its manifest: its tables, and the files it keeps beside them when it has any. */
export interface D1Section {
  tables: readonly D1Entry[];
  files?: D1Entry;
}
const entries = ({ tables, files }: Partial<D1Section> = {}) => [...(tables ?? []), ...(files ? [files] : [])];

/** What a D1 app's tool (the links app, Tasks) gives for the `download` and `config` commands they share. */
export interface D1Tool {
  /** The app's directory (`appDirectory`). */
  app: string;
  /** The app's backup bucket, which `--bucket` replaces. */
  bucket: string;
  /** The manifest's key that holds the app's tables. */
  section: string;
  /** The app's backup prefixes that `--backup` and latest.json may name: BACKUP_PREFIX when not given. */
  pattern?: RegExp;
  /** One of those prefixes, which a refusal shows. */
  example: string;
  /** The download's section with every part checked against the manifest: the tool's own reading. */
  read(root: string): { section: D1Section };
}

/**
 * The backup's manifest and parts from R2 into `root` (manifest.json and parts/<key>), each object owner-only: the
 * newest one (latest.json) unless `--backup` names a prefix. Every part is then checked against the manifest.
 */
function downloadD1(tool: D1Tool, root: string, args: readonly string[]): string[] {
  const bucket = bucketThrough(tool.app, args, bucketOf(args, tool.bucket));
  const backup = chosenBackup(args, root, bucket, tool.pattern, tool.example);
  bucket.get(`${backup}manifest.json`, resolve(root, 'manifest.json'));
  const manifest = readManifestFile(root) as Record<string, Partial<D1Section> | undefined>;
  const keys = entries(manifest[tool.section]).flatMap(({ parts }) => parts.map((part) => part.key));
  fetchParts(bucket, root, backup, keys);
  const { section } = tool.read(root);
  return [
    `backup ${backup}`,
    ...entries(section).map(
      ({ name, rows, parts }) => `PASS ${name} rows=${String(rows)} parts=${String(parts.length)}`,
    ),
  ];
}

/**
 * A D1 app's `download` and `config` commands for `runTool`: `download --out <dir>` fetches and checks a backup into
 * a private directory (`downloadD1`); `config --database-name --database-id --out <file>` writes the restore target's
 * config (`restoreConfig`) into a new owner-only file.
 */
export function d1Commands(
  tool: D1Tool,
): Record<'download' | 'config', (args: string[]) => Outcome | Promise<Outcome>> {
  return {
    download: (args) => downloadD1(tool, privateDirectory(tool.app, required(args, 'download', '--out')), args),
    config: async (args) => {
      const out = required(args, 'config', '--out');
      const [name, id] = [required(args, 'config', '--database-name'), required(args, 'config', '--database-id')];
      await privateText(tool.app, out, restoreConfig(tool.app, name, id));
      return [`wrote ${out}`];
    },
  };
}

/** What a command gives: its lines (passed), or whether it passed and its lines. */
export type Outcome = string[] | { ok: boolean; lines: string[] };

/**
 * The tool's command line, when `url` (the tool's import.meta.url) is the script node started: the command named
 * first runs with the rest of the arguments, its lines print, then `<command> PASS` or `<command> FAIL` (exit 1). A
 * RestoreError prints `FAIL: <message>`; any other failure only `failure`.
 */
export function runTool(
  url: string,
  commands: Record<string, (args: string[]) => Outcome | Promise<Outcome>>,
  failure = 'restore failed',
): void {
  if (!process.argv[1] || resolve(process.argv[1]) !== fileURLToPath(url)) return;
  const [command = '', ...args] = process.argv.slice(2);
  const names = Object.keys(commands);
  const run = async () => {
    const step = Object.hasOwn(commands, command) ? commands[command] : undefined;
    if (!step) throw new RestoreError(`use ${names.slice(0, -1).join(', ')} or ${names.at(-1) ?? ''}`);
    const outcome = await step(args);
    const { ok, lines } = Array.isArray(outcome) ? { ok: true, lines: outcome } : outcome;
    for (const line of lines) console.log(line);
    console.log(`${command} ${ok ? 'PASS' : 'FAIL'}`);
    if (!ok) process.exitCode = 1;
  };
  run().catch((error: unknown) => {
    console.error(`FAIL: ${error instanceof RestoreError ? error.message : failure}`);
    process.exitCode = 1;
  });
}
