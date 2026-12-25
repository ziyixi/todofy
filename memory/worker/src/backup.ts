/**
 * The daily backup, its second copy and the restore (../../docs/backup.md), all of them the apps' shared ones
 * (@ziyixi/backup-kit, @ziyixi/backup-copy): the private bucket `memory-backups` gets every memory with its revisions
 * once a day, the Dropbox namespace `memory-copies` the same.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import { sqlBackup, sqlRestore, type BackupStorage, type Verification } from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';
import { SCHEMA_VERSION } from './store.ts';

export const BACKUP_FORMAT = 'memory-backup-v1';
/** The `meta` row a new object makes itself. */
const OWN_META = 'schema_version';

const job = sqlBackup({
  format: BACKUP_FORMAT,
  schemaVersion: SCHEMA_VERSION,
  clock: (kv) => new ScheduledJob(JOBS['memory-backup'], kv),
  excludedTables: [],
  excluded: { tables: [], meta_keys: [OWN_META] },
  order: 'key',
  rowFilters: { meta: `key != '${OWN_META}'` },
  around: (name, id, run) => step(`backup.${name}`, [`memory-${id}`], run),
});

function verifyLinks(sql: SqlStorage): Verification[] {
  const rows = sql.exec<{ id: string; related: string }>(`SELECT id, related FROM memories ORDER BY id`).toArray();
  const expected = new Set<string>();
  for (const row of rows) {
    for (const target of JSON.parse(row.related) as string[]) expected.add(`${row.id}\0${target}`);
  }
  const actual = new Set(
    sql
      .exec<{ source_id: string; target_id: string }>(`SELECT source_id, target_id FROM memory_links`)
      .toArray()
      .map((edge) => `${edge.source_id}\0${edge.target_id}`),
  );
  const ok = expected.size === actual.size && [...expected].every((edge) => actual.has(edge));
  return [{ name: 'memory_links_parity', expected: expected.size, restored: actual.size, ok }];
}

const restore = sqlRestore(job, { verify: verifyLinks });

export function memoryBackup(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  copies: BackupObjects | undefined,
): StoreHost {
  return storeHost(storage, { job, restore, bucket, copies });
}
