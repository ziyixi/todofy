/**
 * A stand-in for `wrangler r2 object get|put` in a rehearsal of an app's `tools/backup-restore.ts`. The real wrangler
 * takes about a second an object, and a backup holds one or more for every table. Here the bucket's objects lie as files
 * under a directory, `<dir>/<bucket>/<key>`: `saveBucket` writes them from the source's bucket before the tool downloads,
 * `loadBucket` puts what the tool uploaded into the target's bucket. Every `manifest.json` still goes through the real
 * wrangler against the bucket the runtime persisted, so each rehearsal proves the command line and the layout of one
 * read, one missing object and one write.
 *
 * `wranglerThroughFiles(dir, wrangler)` is the tool's `--wrangler`; run as a program this file is that command.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

/** An R2 bucket, as much of it as moving a backup's objects uses (Miniflare's `getR2Bucket`). */
export interface FileBucket {
  list(options?: { cursor?: string }): Promise<{ objects: { key: string }[]; truncated: boolean; cursor?: string }>;
  get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null>;
  put(key: string, value: Uint8Array): Promise<unknown>;
}

/** The tool's `--wrangler`: this program over `dir`, with the app's real `wrangler` for the manifests. */
export function wranglerThroughFiles(dir: string, wrangler: string): string {
  return [process.execPath, join(import.meta.dirname, 'wrangler-files.mts'), dir, wrangler].join(' ');
}

/** Writes every object of `bucket` under `dir` as the bucket `name`. */
export async function saveBucket(bucket: unknown, dir: string, name: string): Promise<void> {
  const source = bucket as FileBucket;
  let cursor: string | undefined;
  do {
    const page = await source.list(cursor === undefined ? {} : { cursor });
    for (const { key } of page.objects) {
      const object = await source.get(key);
      if (object === null) throw new Error(`${key} went away`);
      const path = join(dir, name, key);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, new Uint8Array(await object.arrayBuffer()));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

/** Puts every file the tool uploaded to the bucket `name` under `dir` into `bucket`; answers how many. */
export async function loadBucket(bucket: unknown, dir: string, name: string): Promise<number> {
  const root = join(dir, name);
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile());
  for (const file of files) {
    const path = join(file.parentPath, file.name);
    await (bucket as FileBucket).put(relative(root, path), readFileSync(path));
  }
  return files.length;
}

/** One `r2 object get|put <bucket>/<key> --file <path> …` on the files under `dir`, a manifest's through `wrangler`. */
function run([dir = '', wrangler = '', ...operation]: string[]): void {
  const [scope, noun, verb, object = ''] = operation;
  const path = operation[operation.indexOf('--file') + 1] ?? '';
  if (scope !== 'r2' || noun !== 'object' || (verb !== 'get' && verb !== 'put') || !operation.includes('--file'))
    throw new Error(`no stand-in for: ${operation.join(' ')}`);
  if (object.endsWith('/manifest.json')) {
    execFileSync(wrangler, operation, { stdio: 'inherit' });
    return;
  }
  const stored = join(dir, object);
  if (verb === 'get') copyFileSync(stored, path);
  else {
    mkdirSync(dirname(stored), { recursive: true });
    copyFileSync(path, stored);
  }
}

if (import.meta.main) run(process.argv.slice(2));
