/**
 * The restore of a backup (backup.ts; docs/backup.md) into this object, from its own BACKUPS bucket: the apps' shared
 * engine (@ziyixi/backup-kit `sqlRestore`, by rowid, with the KV family) with the owner call's answers and view, the
 * delivery totals' check and this store's fresh start. The owner starts it (store.ts, `POST /owner/restore`) and only
 * into an empty store: a new object or a fresh namespace, which may hold operation runs Ops refused (no data: the start
 * deletes them). Until it is done, the object refuses every other request, Ops answers no operation run
 * (`unavailable`), and it pauses its own work and its backup.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows. Each
 * part is read from R2 and checked against the manifest's SHA-256 and row count, then its rows go in with their rowids,
 * are read back and compared byte for byte, and the cursor moves, all in one transaction: a failed step repeats the
 * part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail the restore; the owner resumes it with the same call.
 *
 * The last step verifies every table's rows and the KV keys against the manifest, and that delivery_totals (rebuilt by
 * the deliveries triggers) matches the deliveries, and writes that to the status. It moves the Work entry numbers and
 * etags WORK_SEQ_GAP past the backup's, so no new Work notice reuses an event ID the lost store sent and no etag the lost
 * store handed out matches a restored Work, and marks every event source
 * `restored` (events.ts): the business sources take a new baseline at their next check, and the Work Watch source
 * replays from its cursor unless Watch no longer accepts it (watch-events.ts). Then the store backs itself up at once.
 */
import {
  DRILL_OBJECT,
  drillDue,
  drillRecord,
  drillTick,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  RESTORE_STEP_BYTES,
  RESTORE_STEP_PARTS,
  sqlRestore,
  startDrill,
  type DrillRecord,
  type RestoreState,
  type Verification,
} from '@ziyixi/backup-kit';
import { BACKUP_FORMAT, backupJob, backupStatus, MANIFEST, type BackupStorage } from './backup.ts';
import { RESTORED } from './events.ts';

export {
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  RESTORE_STEP_BYTES,
  RESTORE_STEP_PARTS,
  type RestoreState,
  type Verification,
};
export { DRILL_OBJECT, drillRecord, drillTick, type DrillRecord };
/**
 * Work entry numbers and etags a restored store skips. A Work notice's event ID holds its entry's number, and a Dot may
 * hold an etag of the lost store, which went on after the backup: new entries start this far past the backup's sequence,
 * and every Work's etag moves this far, more than the store writes in years.
 */
export const WORK_SEQ_GAP = 1_000_000;

/** What status and the owner call show. */
export interface RestoreView {
  backup: string;
  phase: RestoreState['phase'];
  started_at: string;
  finished_at: string | null;
  backup_created_at: string;
  parts: { loaded: number; total: number };
  error_code: string;
  verification: Verification[] | null;
}

function count(sql: SqlStorage, table: string): number {
  return sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${table}"`).one().n;
}

/** delivery_totals, which the deliveries triggers rebuilt while the rows went in, against the deliveries by state. */
function deliveryTotals(sql: SqlStorage, tables: ReadonlySet<string>): Verification[] {
  if (!tables.has('deliveries')) return [];
  const byState = (query: string) =>
    JSON.stringify(
      sql
        .exec<{ state: string; n: number }>(query)
        .toArray()
        .map((row) => [row.state, row.n]),
    );
  const expected = byState('SELECT state, count(*) AS n FROM deliveries GROUP BY state ORDER BY state');
  const rebuilt = byState('SELECT state, count AS n FROM delivery_totals WHERE count <> 0 ORDER BY state');
  return [
    {
      name: 'delivery_totals',
      expected: count(sql, 'deliveries'),
      restored: sql.exec<{ n: number | null }>('SELECT sum(count) AS n FROM delivery_totals').one().n ?? 0,
      ok: expected === rebuilt,
    },
  ];
}

/** The event sources' marks and the Work numbers that must not be handed out again, in the last step's transaction. */
function freshStart(sql: SqlStorage, state: RestoreState): void {
  const tables = new Set(state.tables.map((table) => table.name));
  // Checked at once: the business sources take their new baselines, the Watch source reads on from its cursor.
  if (tables.has('event_sources')) sql.exec('UPDATE event_sources SET error_code=?, checked_at=0', RESTORED);
  // Never below the backup's sequence: entries after its last row may have been numbered (and sent) already.
  const sequence = state.tables.find((table) => table.name === 'work_entries')?.sequence ?? 0;
  if (tables.has('work_entries')) {
    sql.exec("DELETE FROM sqlite_sequence WHERE name='work_entries'");
    sql.exec(
      "INSERT INTO sqlite_sequence VALUES ('work_entries', max((SELECT coalesce(max(seq), 0) FROM work_entries), ?) + ?)",
      sequence,
      WORK_SEQ_GAP,
    );
  }
  if (tables.has('work')) sql.exec('UPDATE work SET etag = etag + ?', WORK_SEQ_GAP);
}

const restore = sqlRestore(backupJob, { unbound: 'backups_not_bound', verify: deliveryTotals, finish: freshStart });

/** restoreUnfinished: a restore that has not finished, failed included; the store refuses other requests until it is done. */
export const { restoreState, restoreUnfinished, restoreDue, restoreStep } = restore;

/**
 * The monthly restore drill (docs/backup.md "Restore drill"; @ziyixi/backup-kit drill.ts), in the scratch object
 * DRILL_OBJECT: starts (or resumes) a drill of the newest complete backup with this same restore, into that empty
 * object; null, or the start's refusal. The caller arms the scratch's Alarm on null.
 */
export function startStoreDrill(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<string | null> {
  return startDrill(restore, storage, bucket, now);
}

/** When the store's next drill call is due: never before its first complete backup (backup_stale says that). */
export function storeDrillDue(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): number {
  if ((backupStatus(storage, bucket).facts?.last_backup_at ?? null) === null) return Infinity;
  return drillDue(drillRecord(storage.kv), now);
}

export function restoreView(state: RestoreState | undefined): RestoreView | null {
  if (!state) return null;
  return {
    backup: state.backup,
    phase: state.phase,
    started_at: new Date(state.started_at).toISOString(),
    finished_at: state.finished_at === null ? null : new Date(state.finished_at).toISOString(),
    backup_created_at: state.backup_created_at,
    parts: { ...restore.restoreProgress(state) },
    error_code: state.error_code,
    verification: state.verification,
  };
}

type Started = { status: number; error?: string; message?: string; restore?: RestoreView | null };

function refused(status: number, error: string, message: string): Started {
  return { status, error, message };
}

const NOT_EMPTY = 'A restore only fills an empty store: point the app at a new object first (docs/backup.md).';

/**
 * Starts (or resumes) the restore of `backup`, a prefix like `backups/2026-10-28T052300Z/`: only into an empty store,
 * from a complete backup whose tables and columns this release has. An unfinished restore resumes for the same backup
 * (a failed one runs again). The caller arms the Alarm on 202.
 */
export async function startRestore(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  backup: unknown,
  now: number,
): Promise<Started> {
  if (!bucket) return refused(503, 'backups_not_bound', 'This deployment has no BACKUPS bucket.');
  // The owner names the backup: an empty name is not the newest one here.
  const named = typeof backup === 'string' && backup !== '' ? backup : 'none';
  const started = await restore.startRestore(storage, bucket, named, now);
  if (started.ok) return { status: 202, restore: restoreView(started.state) };
  switch (started.code) {
    case 'invalid_backup':
      return refused(
        400,
        'invalid_backup',
        'Name a backup as backups/<job start>/, for example backups/2026-10-28T052300Z/.',
      );
    case 'restore_running':
      return refused(
        409,
        'restore_unfinished',
        `A restore of ${restoreState(storage)?.backup ?? 'another backup'} is unfinished; resume it with the same backup.`,
      );
    case 'store_not_empty':
      return refused(409, 'store_not_empty', NOT_EMPTY);
    case 'backup_not_found':
      return refused(404, 'backup_not_found', `${named} has no manifest: it is not a complete backup.`);
    case 'backup_unreadable':
      return refused(
        422,
        'backup_unreadable',
        `${named}${MANIFEST} is not ${BACKUP_FORMAT} with every part inside its backup.`,
      );
    case 'backup_unsupported':
      return refused(
        422,
        'backup_schema_unsupported',
        started.table === undefined
          ? 'The backup is newer than this release: deploy the release that made it first.'
          : `This release has no table ${started.table} with the backup's columns.`,
      );
  }
}
