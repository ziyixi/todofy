/**
 * The daily backup of the links app (../../docs/backup.md): every table of the D1 database with every column, into the
 * private bucket `links-backups` (binding BACKUPS), and the way back into an empty database. Both are the apps' shared
 * ones (@ziyixi/backup-kit `d1StoreHost`); this module holds what is Links': the format, the tables, the declared job and
 * the restore's last step.
 */
import type { D1BackupConfig, D1RestoreConfig, D1Table } from '@ziyixi/backup-kit';
import { step } from '@ziyixi/tracing';
import { ScheduledJob } from '@ziyixi/worker-jobs';
import { JOBS } from './jobs.ts';

export const BACKUP_FORMAT = 'links-backup-v1';
/**
 * Every table and column of migrations/, in restore order (test/runtime/backup.test.ts compares it with the migrated
 * schema): the links, their kept revisions and the request IDs of the last day. A job reads them in this order, so
 * a revision is never older than its link's row; the restore leaves out the ones newer than it (LINKS_RESTORE).
 * wrangler's d1_migrations is not a table of the app: the manifest names the newest migration, which a restore applies.
 */
// prettier-ignore
export const BACKUP_TABLES: readonly D1Table[] = [
  {
    name: 'links',
    columns: [
      'key', 'target', 'path_mode', 'visibility', 'description', 'tags', 'expire_time', 'create_time', 'update_time',
      'delete_time', 'purge_time', 'revision', 'revision_time', 'etag',
    ],
    key: ['key'],
  },
  {
    name: 'link_revisions',
    columns: ['key', 'revision', 'create_time', 'target', 'path_mode', 'visibility', 'description', 'tags', 'expire_time'],
    key: ['key', 'revision'],
  },
  {
    name: 'request_log',
    columns: ['request_id', 'method', 'name', 'response', 'create_time'],
    key: ['request_id'],
  },
];

/** The store at one moment: every table's row count and the newest write of a link. */
async function changeMark(db: D1Database) {
  const [newest, ...counts] = await db.batch<{ n: number | null }>([
    db.prepare('SELECT max(update_time) AS n FROM links'),
    ...BACKUP_TABLES.map((table) => db.prepare(`SELECT count(*) AS n FROM ${table.name}`)),
  ]);
  const rows = BACKUP_TABLES.map((table, index) => [table.name, counts[index]?.results[0]?.n ?? 0]);
  return { update_time: newest?.results[0]?.n ?? 0, rows: Object.fromEntries(rows) as Record<string, number> };
}

export const LINKS_BACKUP: D1BackupConfig = {
  format: BACKUP_FORMAT,
  section: 'links',
  clock: (kv) => new ScheduledJob(JOBS['links-backup'], kv),
  tables: BACKUP_TABLES,
  changes: { field: 'change_mark', read: changeMark },
  around: (name, job, run) => step(`backup.${name}`, [`links-${job}`], run),
};

/**
 * A link edited or created while the job ran, after its row was read, can have a revision newer than that row, or no row
 * at all. Left in, the next edit of that key would collide with it: key and number are a revision's primary key.
 */
export const LINKS_RESTORE: D1RestoreConfig = {
  finish: () => [
    `DELETE FROM link_revisions
     WHERE revision > coalesce((SELECT revision FROM links WHERE links.key = link_revisions.key), 0)`,
  ],
};
