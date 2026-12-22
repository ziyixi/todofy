#!/usr/bin/env node
/**
 * Restore a backup of Model Router's request log (worker/src/backup.ts; docs/backup.md) into a new, empty D1 and a new
 * private bucket of texts.
 *
 *   download  fetch a backup's manifest and parts from R2 with `wrangler r2 object get` into a private directory
 *           outside the repository, and check every part (SHA-256, rows, columns). By default the newest backup of
 *           `model-router-backups` (its latest.json); `--backup backups/<job start>` names one.
 *   config  write the restore target's wrangler config: its DB binding, the committed account and the absolute
 *           model-router/migrations. It refuses the production database, a path inside the repository and an existing file.
 *   sql     check every part against the manifest again and write one SQL file of INSERTs, one per request, that a
 *           re-run leaves alone.
 *   texts   put every text back under its own key into the new bucket (`--bucket`; never a production one).
 *   verify  check that the restored database holds exactly the backup's requests, row for row, value for value.
 *
 *   node tools/backup-restore.ts download --out <outside>/restore --remote
 *   node tools/backup-restore.ts config --database-name router-restore --database-id <uuid> --out <outside>/restore.toml
 *   node tools/backup-restore.ts sql --in <outside>/restore --out <outside>/router-restore.sql
 *   node tools/backup-restore.ts texts --in <outside>/restore --bucket router-restore-bodies --remote
 *   node tools/backup-restore.ts verify --in <outside>/restore --config <outside>/restore.toml --remote
 *
 * `--local --persist-to <dir>` in place of `--remote` works on a local copy. Files are written owner-only and row
 * contents are never printed. Node only, no dependencies; what every app's tool does alike is tools/backup-restore's.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  appDirectory,
  bucketOf,
  type Bucket,
  bucketThrough,
  d1Commands,
  d1Query,
  type D1Section,
  familyRows,
  MAX_STATEMENT_BYTES,
  privateText,
  readManifestFile,
  required,
  RestoreError,
  runTool,
  sqlLiteral,
} from '../../tools/backup-restore/restore-kit.mts';

export { RestoreError };

const APP = appDirectory(import.meta.url);
const FORMAT = 'model-router-backup-v2';
const BUCKET = 'model-router-backups';
/** The buckets a restore never writes texts to: production's own and the backups'. */
const PRODUCTION_BUCKETS = ['model-router-request-bodies', BUCKET];
const NAME = /^[a-z_][a-z0-9_]*$/;
const TEXT_KEY = /^requests\/[a-z][a-z0-9-]*\/[a-zA-Z0-9_-]+\.json$/;
/** Rows `verify` reads back per `wrangler d1 execute`: a request holds its whole record. */
export const VERIFY_ROWS = 200;

type Value = string | number | null;
interface Section extends Required<D1Section> {
  schema_version: string;
  tables: readonly (D1Section['tables'][number] & { columns: string[] })[];
}
export interface Backup {
  section: Section;
  columns: string[];
  /** The requests as arrays in the columns' order. */
  requests: Value[][];
  /** The texts by their key in the bucket. */
  texts: Map<string, string>;
}

const isValue = (value: unknown) => value === null || typeof value === 'string' || Number.isFinite(value);

/** The manifest's router section with every part checked (SHA-256, width and row counts), its requests and its texts. */
export function readBackup(root: string): Backup {
  const manifest = readManifestFile(root) as { format?: unknown; router?: Partial<Section> };
  if (manifest.format !== FORMAT) throw new RestoreError(`manifest.json: format is not ${FORMAT}`);
  const section = manifest.router as Section | undefined;
  const table = section?.tables?.[0];
  if (!section?.files || table?.name !== 'requests' || section.tables.length !== 1)
    throw new RestoreError('manifest.json has no requests and texts');
  const { columns } = table;
  if (!columns.includes('id') || !columns.every((column) => NAME.test(column)))
    throw new RestoreError('requests: invalid columns');
  const requests = familyRows(root, { ...table, width: columns.length }, { value: isValue }) as Value[][];
  const keys = new Set(requests.map((row) => row[columns.indexOf('body_key')]));
  const texts = new Map<string, string>();
  for (const [key, text] of familyRows(root, { ...section.files, width: 2 }, { value: isValue })) {
    if (typeof key !== 'string' || typeof text !== 'string' || !TEXT_KEY.test(key) || !keys.has(key))
      throw new RestoreError("a text's key is not one of the backup's requests");
    texts.set(key, text);
  }
  return { section, columns, requests, texts };
}

/** The restore SQL: every request once, as an INSERT that a re-run leaves alone. */
export function restoreSql({ section, columns, requests }: Backup): string {
  const insert = `INSERT INTO requests(${columns.join(',')}) VALUES`;
  const lines = [
    `-- Model Router restore of schema ${section.schema_version}. Load it into a new D1 with that migration (or a` +
      ' later, additive one) applied and no requests.',
  ];
  for (const row of requests) {
    const statement = `${insert}(${row.map(sqlLiteral).join(',')}) ON CONFLICT DO NOTHING;`;
    if (Buffer.byteLength(statement) > MAX_STATEMENT_BYTES)
      throw new RestoreError("a request exceeds D1's statement limit");
    lines.push(statement);
  }
  return `${lines.join('\n')}\n`;
}

/** Every text into `bucket` under its own key, through the owner-only file `scratch`, which is gone afterwards. */
export function putTexts({ texts }: Backup, bucket: Pick<Bucket, 'name' | 'put'>, scratch: string): string[] {
  if (PRODUCTION_BUCKETS.includes(bucket.name))
    throw new RestoreError('that is a production bucket: restore only into a new, empty one');
  mkdirSync(dirname(scratch), { recursive: true, mode: 0o700 });
  try {
    for (const [key, text] of texts) {
      writeFileSync(scratch, text, { mode: 0o600 });
      bucket.put(key, scratch, 'application/json');
    }
  } finally {
    rmSync(scratch, { force: true });
  }
  return [`texts=${String(texts.size)}`];
}

/** The restored database against the backup: its migration applied, then every request read back and compared. */
export function verifyRestore(
  { section, columns, requests }: Backup,
  read: (sql: string) => Record<string, unknown>[],
): { ok: boolean; lines: string[] } {
  const names = JSON.parse(String(read('SELECT json_group_array(name) AS m FROM d1_migrations')[0]?.m ?? '[]'));
  const applied = (names as string[]).includes(section.schema_version);
  const id = columns.indexOf('id');
  const expected = new Map(requests.map((row) => [row[id], JSON.stringify(row)]));
  let [found, differing, after] = [0, 0, ''];
  for (;;) {
    const page = read(
      `SELECT id,json_array(${columns.join(',')}) AS r FROM requests WHERE id>${sqlLiteral(after)}
        ORDER BY id LIMIT ${String(VERIFY_ROWS)}`,
    );
    for (const row of page) {
      if (JSON.stringify(JSON.parse(String(row.r))) !== expected.get(String(row.id))) differing += 1;
      found += 1;
    }
    if (page.length < VERIFY_ROWS) break;
    after = String(page.at(-1)?.id);
  }
  const matches = found === expected.size && differing === 0;
  return {
    ok: applied && matches,
    lines: [
      `${applied ? 'PASS' : 'FAIL'} schema_version ${section.schema_version}${applied ? '' : ' (not applied)'}`,
      `${matches ? 'PASS' : 'FAIL'} requests rows=${String(found)}/${String(expected.size)}` +
        (differing ? ` differing=${String(differing)}` : ''),
    ],
  };
}

runTool(import.meta.url, {
  ...d1Commands({
    app: APP,
    bucket: BUCKET,
    section: 'router',
    example: 'backups/2026-12-23T044700Z/',
    read: readBackup,
  }),
  sql: async (args) => {
    const backup = readBackup(required(args, 'sql', '--in'));
    await privateText(APP, required(args, 'sql', '--out'), restoreSql(backup));
    return [`requests=${String(backup.requests.length)}`, `texts=${String(backup.texts.size)}`];
  },
  texts: (args) => {
    const root = required(args, 'texts', '--in');
    const bucket = bucketThrough(APP, args, bucketOf(args));
    return putTexts(readBackup(root), bucket, resolve(root, 'text.json'));
  },
  verify: (args) => verifyRestore(readBackup(required(args, 'verify', '--in')), (sql) => d1Query(APP, args, sql)),
});
