/**
 * HomeState's whole backup (`homeBackup`) and the way back: the kit's store host (@ziyixi/backup-kit storeHost), which an
 * empty HomeState with a backup restores itself by, and the kit's restore (`sqlRestore`, by rowid, without the KV
 * family) with Home's fresh start. A new object asks its bucket for the newest backup, and first brings the newest copy
 * back from Dropbox when the bucket is empty too (a new account); the owner may name another with RestoreBackup (api.ts).
 * Until that is settled HomeState refuses every other call (RESTORE_RUNNING) and its tick writes nothing, for a week at
 * most while Storage has no Dropbox to look in: one row would make the store one that a restore no longer fills.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows
 * from at most RESTORE_STEP_PARTS parts. Each part is read from R2 and checked against the manifest's SHA-256 and row
 * count, then its rows go in with their rowids, are read back and compared byte for byte, and the cursor moves, all in
 * one transaction: a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail
 * the restore; the host resumes it an hour later, the owner at once with the same call.
 *
 * The last step verifies every table's rows against the manifest and writes that to the status. It keeps an
 * AUTOINCREMENT table's sequence at least at the backup's, and moves the attention sequence ATTENTION_SEQUENCE_GAP past
 * every number the backup holds: the lost store went on numbering occurrences after the backup and the personal MCP
 * keeps a cursor of them, so no new occurrence may reuse a number it saw, and its cursor must not be ahead of Home's
 * head. The inbox's item numbers (M-<n>, items/schema.ts) move ITEM_NUMBER_GAP past the backup's for the same reason:
 * the owner may have seen numbers the lost store handed out. Website sync receipts stay as the backup holds them
 * (docs/backup.md says what that leaves open). A run of the operation queue the backup holds unfinished ends `lost`
 * (`restored`): the lost store may have sent or ended it since, so it is never continued. Then the store backs itself up
 * at once.
 */
import type { BackupObjects } from '@ziyixi/backup-copy';
import {
  DRILL_OBJECT,
  drillDue,
  drillRecord,
  drillTick,
  RESTORE_MAX_ERRORS,
  RESTORE_RETRY_MS,
  sqlRestore,
  startDrill,
  type DrillRecord,
  type RestoreState,
} from '@ziyixi/backup-kit';
import { storeHost, type StoreHost } from '@ziyixi/backup-kit/store';
import { ATTENTION_SEQUENCE_KEY } from './attention-state.ts';
import { backupJob, type BackupStorage } from './backup.ts';
import { endRestoredRuns } from './guardrails/ledger.ts';
import { RETIRED_TABLES } from './guardrails/schema.ts';
import { WAKE_KEY } from './guardrails/wake.ts';
import { restartItems } from './items/move.ts';
import { ITEMS_TABLE, RETIRED_ITEM_COLUMNS } from './items/schema.ts';

export { RESTORE_MAX_ERRORS, RESTORE_RETRY_MS, type RestoreState };
export { DRILL_OBJECT, drillRecord, drillTick, type DrillRecord };
/**
 * Attention occurrence numbers a restored store skips: far more new occurrences than Home records in years (a few a
 * day), and far below the sequence's 2^31 bound.
 */
export const ATTENTION_SEQUENCE_GAP = 1_000_000;
/** Item numbers a restored store skips: far more items than Home opens between two backups, and still short to say. */
export const ITEM_NUMBER_GAP = 10_000;
/** What HomeState throws for every other call while its store waits for its backup (api.ts answers RESTORE_RUNNING). */
export const RESTORE_RUNNING = 'restore_running';

/** Home's fresh start, in the last step's transaction: the numbers that must not be handed out again, the lost runs. */
function freshStart(sql: SqlStorage, _state: RestoreState, now: number): void {
  // Past every occurrence number the backup holds (its head and its rows), by the gap: see the file's comment.
  const head = sql
    .exec<{ n: number }>(
      `SELECT max(
      coalesce((SELECT CAST(doc AS INTEGER) FROM state WHERE key = ?), 0),
      coalesce((SELECT max(occurrence_seq) FROM attention_occurrences), 0)) AS n`,
      ATTENTION_SEQUENCE_KEY,
    )
    .one().n;
  sql.exec(
    `INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
    ATTENTION_SEQUENCE_KEY,
    String(head + ATTENTION_SEQUENCE_GAP),
    now,
  );
  // Past every item number the backup holds (its sequence and its rows), by the gap, even when it holds none.
  const items = sql
    .exec<{ n: number }>(
      `SELECT max(
      coalesce((SELECT seq FROM sqlite_sequence WHERE name = ?), 0),
      coalesce((SELECT max(number) FROM ${ITEMS_TABLE}), 0)) AS n`,
      ITEMS_TABLE,
    )
    .one().n;
  sql.exec('DELETE FROM sqlite_sequence WHERE name = ?', ITEMS_TABLE);
  sql.exec('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', ITEMS_TABLE, items + ITEM_NUMBER_GAP);
  // A wake the backup holds was answered, or not, since: a restored Home judges anew what waits (guardrails/wake.ts).
  sql.exec('DELETE FROM state WHERE key = ?', WAKE_KEY);
  // A run the backup holds unfinished is never continued (guardrails/ledger.ts): the source may have run it since.
  endRestoredRuns(sql, now);
  // Nor a repair, and an item of a release before the cards waits for no approval any more (items/move.ts).
  restartItems(sql, now);
}

const restore = sqlRestore(backupJob, {
  finish: freshStart,
  retiredTables: RETIRED_TABLES,
  retiredColumns: { [ITEMS_TABLE]: RETIRED_ITEM_COLUMNS },
});

/** What the drill's scratch object runs by itself: a restore's steps, and the state the main object reads back. */
export const { restoreState, restoreStep } = restore;

/** The whole backup, for HomeState's Alarm and its views: nothing without the bucket, no copy without BACKUP_COPIES. */
export const homeBackup = (
  storage: BackupStorage,
  { BACKUPS: bucket, BACKUP_COPIES: copies }: { BACKUPS?: R2Bucket; BACKUP_COPIES?: BackupObjects },
): StoreHost => storeHost(storage, { job: backupJob, restore, bucket, copies });

/**
 * The monthly restore drill (docs/backup.md "Restore drill"; @ziyixi/backup-kit drill.ts), in the scratch object
 * DRILL_OBJECT: starts (or resumes) a drill of the newest complete backup with this same restore, into that empty
 * object; null, or the start's refusal. The caller arms the scratch's Alarm on null.
 */
export function startHomeDrill(
  storage: BackupStorage,
  bucket: R2Bucket | undefined,
  now: number,
): Promise<string | null> {
  return startDrill(restore, storage, bucket, now);
}

/**
 * When the main object's next drill call is due: never before its first complete backup (backup_stale says that), and
 * at once after a failed drill kept under another release than `build` (drillTick's), so a fix is proved when it ships.
 */
export function homeDrillDue(storage: BackupStorage, bucket: R2Bucket | undefined, now: number, build: string): number {
  const { configured, lastComplete } = backupJob.manualFacts(storage, bucket);
  if (!configured || lastComplete === null) return Infinity;
  return drillDue(drillRecord(storage.kv), now, build);
}
