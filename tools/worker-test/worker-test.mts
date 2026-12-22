/**
 * The pieces every Worker's workerd test harness (<app>/worker/test/runtime/harness.ts) used to repeat: the esbuild
 * bundle of the Worker, Miniflare's log capture, an owner's requests over loopback, an answer read at once, D1
 * migrations as wrangler applies them, a probe Worker's calls, request IDs, Status reasons, rejections and D1's row meter.
 *
 * Test tooling only. BUILD.bazel declares its consumers and test_app_isolation.py enforces the source boundary. It
 * imports Node builtins only: a harness passes its own esbuild `build`, so the module runs from any app's runfiles.
 * Its own checks run with `bazel test //tools/worker-test:check`.
 */
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** The compatibility date of the harnesses' Workers and their fixture Workers. */
export const COMPATIBILITY_DATE = '2026-12-16';

/** esbuild's `build` (its options typed by esbuild itself), as much of its result as bundling a Worker reads. */
export type Build = (options: never) => Promise<{ readonly outputFiles?: readonly { readonly text: string }[] }>;

/** How a Worker's sources bundle, where they differ from a plain Worker. */
export interface BundleOptions {
  /** `neutral` (default) or `browser`, for sources that pick a package's browser build. */
  readonly platform?: 'neutral' | 'browser';
  /** Package fields in resolution order; `['module', 'main']` by default, `[]` for esbuild's own default. */
  readonly mainFields?: readonly string[];
  /** Export conditions; `['workerd', 'worker', 'import']` by default, `[]` for esbuild's own default. */
  readonly conditions?: readonly string[];
  /** Modules the runtime provides; `['cloudflare:workers']` by default. */
  readonly external?: readonly string[];
  /** Loaders by file extension (text prompts, inlined stylesheets). */
  readonly loader?: Readonly<Record<string, string>>;
  /** Keep symlinked workspace packages at their link paths when resolving (Bazel's runfiles). */
  readonly preserveSymlinks?: boolean;
}

/**
 * A bundler of the Worker under `root`: `bundle(entry)` (default `src/index.ts`) answers the module script workerd runs,
 * one esbuild run per entry for the whole test file. Under Bazel the app's own node_modules resolve the bare imports.
 */
export function workerBundler(
  build: Build,
  root: string,
  options: BundleOptions = {},
): (entry?: string) => Promise<string> {
  const bundles = new Map<string, Promise<string>>();
  return (entry = 'src/index.ts') => {
    const cached = bundles.get(entry);
    if (cached !== undefined) return cached;
    const mainFields = options.mainFields ?? ['module', 'main'];
    const conditions = options.conditions ?? ['workerd', 'worker', 'import'];
    const settings = {
      ...(process.env.TEST_SRCDIR
        ? {
            nodePaths: [`${process.cwd()}/node_modules`],
            ...(options.preserveSymlinks === true ? { preserveSymlinks: true } : {}),
          }
        : {}),
      entryPoints: [join(root, entry)],
      bundle: true,
      format: 'esm',
      platform: options.platform ?? 'neutral',
      target: 'es2024',
      ...(mainFields.length === 0 ? {} : { mainFields }),
      ...(conditions.length === 0 ? {} : { conditions }),
      external: options.external ?? ['cloudflare:workers'],
      ...(options.loader === undefined ? {} : { loader: options.loader }),
      write: false,
      logLevel: 'silent',
    };
    const bundle = build(settings as never).then((result) => {
      const output = result.outputFiles?.[0];
      if (output === undefined) throw new Error('esbuild produced no output');
      return output.text;
    });
    bundles.set(entry, bundle);
    return bundle;
  };
}

/** One structured log entry of Miniflare's `handleStructuredLogs`. */
export interface LogEntry {
  readonly level: string;
  readonly message: string;
}

/** The Worker's log lines, kept instead of printed (warnings and errors are printed too): Miniflare's log handler. */
export function logCapture(): { readonly logs: string[]; readonly handleStructuredLogs: (entry: LogEntry) => void } {
  const logs: string[] = [];
  return {
    logs,
    handleStructuredLogs: ({ level, message }) => {
      logs.push(message);
      if (level === 'warn' || level === 'error') process.stderr.write(`${message}\n`);
    },
  };
}

/** The headers of an owner's mutation over loopback: its Origin, the CSRF header and a JSON body. */
export function ownerMutationHeaders(origin: string): Record<string, string> {
  return { origin, 'x-csrf-token': '1', 'content-type': 'application/json' };
}

/** An answer of Miniflare's `dispatchFetch` or a Worker's `fetch`, as much of it as `readAtOnce` copies. */
export interface WorkerAnswer {
  readonly status: number;
  readonly statusText: string;
  readonly headers: { forEach(each: (value: string, name: string) => void): void; getSetCookie(): string[] };
  arrayBuffer(): Promise<ArrayBuffer>;
}

/**
 * The answer with its body read as soon as it arrives. `dispatchFetch` answers a second Response around the first one's
 * body and drops the first; when that one is collected, undici cancels a body nobody has read yet. So a test that kept
 * one answer while it waited for another failed now and then with "Body is unusable".
 */
export async function readAtOnce(answer: Promise<WorkerAnswer>): Promise<Response> {
  const response = await answer;
  const headers = new Headers();
  response.headers.forEach((value, name) => {
    if (name.toLowerCase() !== 'set-cookie') headers.append(name, value);
  });
  for (const cookie of response.headers.getSetCookie()) headers.append('set-cookie', cookie);
  const nullBody = response.status === 204 || response.status === 205 || response.status === 304;
  return new Response(nullBody ? null : await response.arrayBuffer(), {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The D1 migration files under `dir`, in the order wrangler applies them. */
export async function migrationFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((file) => file.endsWith('.sql')).sort();
}

/** The D1 migrations under `dir` as single statements, comments removed. */
export async function migrationStatements(dir: string): Promise<string[]> {
  const statements: string[] = [];
  for (const file of await migrationFiles(dir)) {
    const text = (await readFile(join(dir, file), 'utf8'))
      .split('\n')
      .map((line) => line.replace(/--.*$/, ''))
      .join('\n');
    let trigger = '';
    for (const part of text.split(/;\s*(?:\n|$)/)) {
      const statement = trigger + part.trim();
      // A trigger's body holds statements of its own; the trigger ends at the line `END;`.
      const open = /^CREATE TRIGGER\b/i.test(statement) && part.trim() !== 'END';
      trigger = open ? `${statement};\n` : '';
      if (!open && statement !== '') statements.push(statement);
    }
  }
  return statements;
}

/** A D1 database, as much of it as applying migrations uses. */
export interface MigrationTarget {
  /** Runs statements of one line each. */
  exec(query: string): Promise<unknown>;
}

/**
 * Applies the migrations under `dir` to `db` and records them in `d1_migrations`, as wrangler does (a backup reads it).
 * All in one call: a call takes as long as many statements, and every test with a database of its own waits for them.
 */
export async function applyMigrations(db: MigrationTarget, dir: string): Promise<void> {
  const statements = [
    'CREATE TABLE d1_migrations(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
    ...(await migrationStatements(dir)),
    ...(await migrationFiles(dir)).map((file) => `INSERT INTO d1_migrations(name) VALUES('${file}')`),
  ];
  await db.exec(statements.map((statement) => statement.replaceAll('\n', ' ')).join('\n'));
}

/** Something that reaches a Worker by name (Miniflare). */
export interface WorkerSource {
  getWorker(name: string): Promise<{ fetch(url: string, init?: never): Promise<unknown> }>;
}

/**
 * The calls of a probe Worker that answers a POST of `{op, args}` with `{ok}` or `{error}` (a harness's view of the
 * Worker's objects and entrypoints): `call(op, args)` answers `ok` and throws `<op>: <error>` on an error.
 */
export function probeCaller(
  mf: WorkerSource,
  name: string,
  url = `http://${name}/`,
): (op: string, args: unknown[]) => Promise<unknown> {
  return async (op, args) => {
    const worker = await mf.getWorker(name);
    const response = (await worker.fetch(url, {
      method: 'POST',
      body: JSON.stringify({ op, args }),
    } as never)) as Response;
    const result = (await response.json()) as { ok?: unknown; error?: string };
    if (result.error !== undefined) throw new Error(`${op}: ${result.error}`);
    return result.ok;
  };
}

/** A fresh AIP-155 request ID. */
export function op(): string {
  return randomUUID();
}

/** The ErrorInfo reason of a thrown RpcStatusError (a typed client's rejection) or of a google.rpc.Status body. */
export function reasonOf(errorOrBody: unknown): string | undefined {
  const status = (errorOrBody as { status?: { reason?: string } } | null)?.status;
  if (status?.reason !== undefined) return status.reason;
  const details =
    (errorOrBody as { error?: { details?: { '@type': string; reason?: string }[] } } | null)?.error?.details ?? [];
  return details.find((detail) => detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo')?.reason;
}

/** The rejection of `promise` (a test fails when it resolves). */
export async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

/** One D1 result, as much as the meter reads. */
interface Metered {
  readonly meta: { readonly rows_read: number; readonly rows_written: number };
  readonly results: readonly Record<string, unknown>[];
}

/**
 * D1's own row metrics of every statement run through the returned binding (all, run, first and each statement of a
 * batch): a store-level test's proof that a read or a write stays bounded. `binding` is a D1 database (Miniflare's
 * binding proxy); the returned one has its type.
 */
export function measuredReads<D>(binding: D): {
  db: D;
  metrics: { statements: number; rowsRead: number; rowsWritten: number };
} {
  type Statement = { bind(...values: unknown[]): Statement; all(): Promise<Metered>; run(): Promise<Metered> };
  const source = binding as unknown as {
    prepare(query: string): Statement;
    batch(statements: Statement[]): Promise<Metered[]>;
  };
  const metrics = { statements: 0, rowsRead: 0, rowsWritten: 0 };
  const originals = new WeakMap<object, Statement>();
  function record<T extends Metered>(result: T): T {
    metrics.statements++;
    metrics.rowsRead += result.meta.rows_read;
    metrics.rowsWritten += result.meta.rows_written;
    return result;
  }
  function wrap(statement: Statement): object {
    const counted = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      all: async () => record(await statement.all()),
      run: async () => record(await statement.run()),
      first: async (column?: string) => {
        const row = record(await statement.all()).results[0];
        return column === undefined ? (row ?? null) : (row?.[column] ?? null);
      },
    };
    originals.set(counted, statement);
    return counted;
  }
  const db = {
    prepare: (query: string) => wrap(source.prepare(query)),
    batch: async (statements: object[]) =>
      (await source.batch(statements.map((statement) => originals.get(statement) ?? (statement as Statement)))).map(
        record,
      ),
  };
  return { db: db as unknown as D, metrics };
}
