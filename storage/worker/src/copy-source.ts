/**
 * The second copy is a restricted read of an existing Storage backup. Its input is the private R2 backup,
 * unchanged. Reuse the normal part names, checks, compression, copy protocol and restore engine. Only the client
 * and metadata parts need different bytes. Client IDs still link historical usage to namespaces.
 */
import { isRecord, type BackupObjects, type CopyDeps } from '@ziyixi/backup-copy';
import {
  BACKUP_STEP_BYTES,
  limitedBucket,
  MANIFEST,
  manifestParts,
  MAX_MANIFEST_BYTES,
  partKey,
  rowLine,
  sha256Hex,
  storePart,
  timestamp,
  type BackupPart,
  type BackupStorage,
} from '@ziyixi/backup-kit';
import { copyDeps } from '@ziyixi/backup-kit/host';
import { readCapped } from '@ziyixi/proto/read-capped';
import { within } from '@ziyixi/worker-kit/dependency';
import { BACKUP_FORMAT, backupJob, SCHEMA_VERSION, storeTables, type StoreTable } from './backup.ts';

const MANIFEST_KEY = /^(backups\/\d{4}-\d{2}-\d{2}T\d{6}Z\/)manifest\.json$/;
// A step counts UTF-16 units and can finish one additional SQL row. File contents never enter these tables.
const MAX_BYTES = 4 * BACKUP_STEP_BYTES;
const NUMERIC_SETTINGS = new Set(['quota_limit', 'failure_sequence', 'quota_reconciled']);
type Bytes = Uint8Array<ArrayBuffer>;
type Family = StoreTable & { rows: number; bytes: number; parts: BackupPart[] };

function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error('copy_invalid');
}

/** A restored client is a historical reference only. This value can never match a SHA-256 digest. */
function project(table: StoreTable, line: string, checking: boolean): string | null {
  const row: unknown = JSON.parse(line);
  valid(Array.isArray(row) && row.length === table.columns.length);
  const cells = row as unknown[];
  const at = (name: string) => table.columns.indexOf(name);
  if (table.name === 'metadata') {
    const key = cells[at('key')],
      value = cells[at('value')];
    const allowed = typeof key === 'string' && NUMERIC_SETTINGS.has(key);
    valid(!checking || allowed);
    if (!allowed) return null;
    valid(typeof value === 'string' && Number.isSafeInteger(JSON.parse(value)));
    return line;
  }
  const id = cells[at('id')];
  valid(typeof id === 'string' && at('token_sha256') >= 0 && at('revoked') >= 0);
  const disabled = 'disabled:' + id;
  valid(!checking || (cells[at('token_sha256')] === disabled && cells[at('revoked')] === 1));
  cells[at('token_sha256')] = disabled;
  cells[at('revoked')] = 1;
  return rowLine(cells);
}

/** Read one bounded SQL part and check its bytes before deriving any replacement from them. */
async function readPart(bucket: R2Bucket, part: BackupPart) {
  valid(part.bytes <= MAX_BYTES);
  const object = await bucket.get(part.key);
  valid(object && object.size === part.bytes);
  const data = await readCapped(object.body, part.bytes);
  valid(data && data.length === part.bytes && (await sha256Hex(data)) === part.sha256);
  const plain = await readCapped(new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip')), MAX_BYTES);
  valid(plain && plain.at(-1) === 10);
  let count = 0;
  for (let line = plain.indexOf(10); line !== -1; line = plain.indexOf(10, line + 1)) count++;
  valid(count === part.rows);
  return { data, plain };
}

async function safeLines(bucket: R2Bucket, table: StoreTable, part: BackupPart, checking: boolean): Promise<string[]> {
  const { plain } = await readPart(bucket, part);
  const rows = new TextDecoder('utf-8', { fatal: true }).decode(plain).split('\n').filter(Boolean);
  valid(rows.length === part.rows);
  return rows.map((line) => project(table, line, checking)).filter((line) => line !== null);
}

/** Validate the whole table list and every part path. No extra manifest properties travel to the copy. */
function families(
  storage: BackupStorage,
  text: string,
  prefix: string,
): { tables: Family[]; started_at: string; created_at: string } {
  const value: unknown = JSON.parse(text);
  valid(isRecord(value) && value.schema_version === SCHEMA_VERSION && Array.isArray(value.tables));
  const parts = manifestParts(text, prefix, BACKUP_FORMAT, backupJob.families);
  valid(Array.isArray(parts));
  const schemas = new Map(storeTables(storage.sql).map((table) => [table.name, table]));
  const tables: Family[] = [];
  for (const input of value.tables as unknown[]) {
    valid(isRecord(input) && typeof input.name === 'string' && Array.isArray(input.parts));
    const schema = schemas.get(input.name);
    valid(
      schema &&
        JSON.stringify(schema.columns) === JSON.stringify(input.columns) &&
        JSON.stringify(schema.key) === JSON.stringify(input.key),
    );
    schemas.delete(input.name);
    const checked = (input.parts as BackupPart[]).map(({ key, rows, bytes, sha256 }, index) => {
      valid(key === partKey(prefix, 'tables/' + schema.name, index + 1));
      return { key, rows, bytes, sha256 };
    });
    tables.push({ ...schema, rows: Number(input.rows), bytes: Number(input.bytes), parts: checked });
  }
  valid(schemas.size === 0);
  const { started_at, created_at } = value;
  valid(
    typeof started_at === 'string' &&
      typeof created_at === 'string' &&
      timestamp(Date.parse(started_at)) === started_at &&
      timestamp(Date.parse(created_at)) === created_at,
  );
  return { tables, started_at, created_at };
}

interface Snapshot {
  readonly files: Map<string, Bytes>;
  readonly ordinary: Map<string, BackupPart>;
}

/** One step's restricted source. In checking mode reject any incoming authorization before SQL restore starts. */
async function snapshot(
  storage: BackupStorage,
  bucket: R2Bucket,
  prefix: string,
  checking: boolean,
): Promise<Snapshot> {
  const manifest = await bucket.get(prefix + MANIFEST);
  valid(manifest && manifest.size <= MAX_MANIFEST_BYTES);
  const doc = families(storage, await manifest.text(), prefix);
  const files = new Map<string, Bytes>();
  const ordinary = new Map<string, BackupPart>();
  let left = MAX_BYTES;
  // Capture only the recompressed SQL parts in memory. No put goes to the real bucket.
  const output = {
    put: (key: string, data: Bytes) => {
      left -= data.byteLength;
      valid(left >= 0);
      files.set(key, data);
      return Promise.resolve(null);
    },
  } as unknown as R2Bucket;
  for (const table of doc.tables) {
    if (table.name !== 'clients' && table.name !== 'metadata') {
      for (const part of table.parts) ordinary.set(part.key, part);
      continue;
    }
    const parts: BackupPart[] = [];
    for (const input of table.parts) {
      const lines = await safeLines(bucket, table, input, checking);
      if (lines.length && !checking)
        parts.push(await storePart(output, partKey(prefix, 'tables/' + table.name, parts.length + 1), lines));
    }
    if (checking) continue;
    table.parts = parts;
    table.rows = parts.reduce((n, p) => n + p.rows, 0);
    table.bytes = parts.reduce((n, p) => n + p.bytes, 0);
  }
  if (!checking) {
    const encoded = new TextEncoder().encode(
      JSON.stringify({
        format: BACKUP_FORMAT,
        schema_version: SCHEMA_VERSION,
        ...doc,
        excluded: backupJob.config.excluded,
      }),
    );
    valid(encoded.byteLength <= MAX_MANIFEST_BYTES);
    files.set(prefix + MANIFEST, encoded);
  }
  return { files, ordinary };
}

export async function checkCopy(storage: BackupStorage, bucket: R2Bucket, prefix: string): Promise<void> {
  await within('R2', 30_000, snapshot(storage, limitedBucket(bucket), prefix, true));
}

/** The SDK asks for the manifest first. Reject anything outside that checked list, even in a later copy step. */
function sourceBucket(storage: BackupStorage, bucket: R2Bucket): R2Bucket {
  let current: Snapshot | undefined;
  async function get(key: string, options?: R2GetOptions) {
    const prefix = MANIFEST_KEY.exec(key)?.[1];
    if (prefix && !current?.files.has(key)) current = await snapshot(storage, bucket, prefix, false);
    const part = current?.ordinary.get(key);
    const bytes = part ? (await readPart(bucket, part)).data : current?.files.get(key);
    valid(bytes);
    const etag = part?.sha256 ?? (await sha256Hex(bytes));
    if (options?.onlyIf && !(options.onlyIf instanceof Headers)) valid(options.onlyIf.etagMatches === etag);
    return {
      size: bytes.byteLength,
      etag,
      body: new Blob([bytes]).stream(),
      arrayBuffer: () => Promise.resolve(bytes.buffer),
      text: () => Promise.resolve(new TextDecoder().decode(bytes)),
    };
  }
  return { get } as unknown as R2Bucket;
}

/** The copy only. A new account pulls through its own, writable bucket before this source is used. */
export function exportCopy(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): CopyDeps {
  const deps = copyDeps(storage, { job: backupJob, bucket, copies });
  return {
    ...deps,
    source: {
      objects: (text, prefix) => deps.source.objects(text, prefix),
      bucket: bucket && sourceBucket(storage, bucket),
    },
  };
}
