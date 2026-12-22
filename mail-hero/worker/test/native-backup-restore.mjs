// What the tests of the snapshots restore with: the owner's restore tool (deploy/backup/native_backup.py) downloads a
// snapshot through the Worker's own backup API, over HTTP, and restores it offline.
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from './runtime-harness.mjs';

const run = promisify(execFile);
const python = process.env.MAILHERO_TEST_PYTHON ? resolve(ROOT, '../..', process.env.MAILHERO_TEST_PYTHON) : 'python3';
const TOOLS = join(ROOT, '../deploy/backup');
export const BACKUP_TOKEN = 'synthetic-backup-token-'.padEnd(40, '0');

// The tool's client takes an https origin only; the test's Worker answers plain HTTP on this machine.
const DOWNLOAD = `
import json, os, sys
sys.path.insert(0, sys.argv[1])
import native_backup as native
os.umask(0o077)
client = native.legacy.Client('https://mail.example.invalid', sys.argv[2])
client.origin = sys.argv[3]
print(json.dumps(native.download(client, sys.argv[4], sys.argv[5])))
`;
const TABLES = `
import json, sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    print(json.dumps(db.execute(sys.argv[2]).fetchall()))
`;
async function py(...args) {
  const { stdout } = await run(python, args, { env: { ...process.env, no_proxy: '*' }, encoding: 'utf8' });
  return JSON.parse(stdout);
}

/** Downloads a verified snapshot into the new directory `bundle`. */
export const download = (h, backupID, bundle) => py('-c', DOWNLOAD, TOOLS, BACKUP_TOKEN, h.origin, backupID, bundle);

/** Restores a download into the new directory `destination`, with the deletions it came with. */
export const restore = (bundle, receipt, destination) =>
  py(
    ...[join(TOOLS, 'native_backup.py'), 'restore', '--bundle', bundle, '--receipt-sha256', receipt],
    ...['--latest-deletions', join(bundle, 'latest-deletions.json'), '--destination', destination],
  );

/** The rows a query finds in a restored database. */
export const restoredRows = (destination, sql) => py('-c', TABLES, join(destination, 'database.sqlite'), sql);

/** A restored mail store: every file by its key, with its bytes and its original metadata. */
export async function restoredFiles(destination) {
  const { objects } = JSON.parse(await readFile(join(destination, 'r2-objects.json'), 'utf8'));
  return new Map(
    await Promise.all(
      objects.map(async (item) => [item.key, { ...item, body: await readFile(join(destination, item.path)) }]),
    ),
  );
}
