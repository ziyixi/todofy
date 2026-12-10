/**
 * The restore of a backup (backup.ts; docs/backup.md) into this HomeState, from its own HOME_BACKUPS bucket: the apps'
 * shared engine (@ziyixi/backup-kit `sqlRestore`, by rowid, without the KV family) with Home's answers, view and fresh
 * start. The owner starts it with RestoreBackup (api.ts, behind Access, Origin and CSRF like every owner write), and
 * only into an empty store: a new object or a fresh namespace. Until it is done, HomeState refuses every other call
 * (RESTORE_RUNNING) and its tick does nothing.
 *
 * One bounded step per Alarm, a second apart: the next parts in the manifest's order, up to RESTORE_STEP_BYTES of rows
 * from at most RESTORE_STEP_PARTS parts. Each part is read from R2 and checked against the manifest's SHA-256 and row
 * count, then its rows go in with their rowids, are read back and compared byte for byte, and the cursor moves, all in
 * one transaction: a failed step repeats the part without duplicates. RESTORE_MAX_ERRORS failed steps in a row fail
 * the restore; the owner resumes it with the same call.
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
import type { CopyFacts } from '@ziyixi/backup-copy';
import {
  DRILL_OBJECT, drillDue, drillRecord, drillTick, RESTORE_MAX_ERRORS, RESTORE_RETRY_MS, RESTORE_STEP_BYTES, RESTORE_STEP_PARTS, sqlRestore,
  startDrill, type DrillRecord, type DrillScratch, type RestoreState, type Verification,
} from '@ziyixi/backup-kit';
import type { BackupRestore, BackupStatus } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { ATTENTION_SEQUENCE_KEY } from './attention-state.ts';
import { homeSecondCopy, homeVerification } from './backup-overview.ts';
import { backupJob, backupStatus, type BackupStorage } from './backup.ts';
import { endRestoredRuns } from './guardrails/ledger.ts';
import { ITEMS_TABLE } from './items/schema.ts';
import { iso, isoOrNull } from './time.ts';

export { RESTORE_MAX_ERRORS, RESTORE_RETRY_MS, RESTORE_STEP_BYTES, RESTORE_STEP_PARTS, type RestoreState, type Verification };
export { DRILL_OBJECT, drillRecord, drillTick, type DrillRecord, type DrillScratch };
/**
 * Attention occurrence numbers a restored store skips: far more new occurrences than Home records in years (a few a
 * day), and far below the sequence's 2^31 bound.
 */
export const ATTENTION_SEQUENCE_GAP = 1_000_000;
/** Item numbers a restored store skips: far more items than Home opens between two backups, and still short to say. */
export const ITEM_NUMBER_GAP = 10_000;
/** What HomeState throws for every other call while a restore is unfinished (api.ts answers RESTORE_RUNNING). */
export const RESTORE_RUNNING = 'restore_running';

/** RestoreBackup's refusals; api.ts maps each to its reason. */
export type RestoreRefusal = 'invalid_backup' | 'backup_not_found' | 'backup_unsupported' | 'store_not_empty' | 'restore_running';
export type StartedRestore = { readonly ok: true } | { readonly ok: false; readonly code: RestoreRefusal };

/** Home's fresh start, in the last step's transaction: the numbers that must not be handed out again, the lost runs. */
function freshStart(sql: SqlStorage, _state: RestoreState, now: number): void {
  // Past every occurrence number the backup holds (its head and its rows), by the gap: see the file's comment.
  const head = sql.exec<{ n: number }>(`SELECT max(
      coalesce((SELECT CAST(doc AS INTEGER) FROM state WHERE key = ?), 0),
      coalesce((SELECT max(occurrence_seq) FROM attention_occurrences), 0)) AS n`, ATTENTION_SEQUENCE_KEY).one().n;
  sql.exec(`INSERT INTO state (key, doc, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at`,
  ATTENTION_SEQUENCE_KEY, String(head + ATTENTION_SEQUENCE_GAP), now);
  // Past every item number the backup holds (its sequence and its rows), by the gap, even when it holds none.
  const items = sql.exec<{ n: number }>(`SELECT max(
      coalesce((SELECT seq FROM sqlite_sequence WHERE name = ?), 0),
      coalesce((SELECT max(number) FROM ${ITEMS_TABLE}), 0)) AS n`, ITEMS_TABLE).one().n;
  sql.exec('DELETE FROM sqlite_sequence WHERE name = ?', ITEMS_TABLE);
  sql.exec('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)', ITEMS_TABLE, items + ITEM_NUMBER_GAP);
  // A run the backup holds unfinished is never continued (guardrails/ledger.ts): the source may have run it since.
  endRestoredRuns(sql, now);
}

const restore = sqlRestore(backupJob, { finish: freshStart });

/** restoreUnfinished: a restore that has not finished, failed included; HomeState refuses other calls until it is done. */
export const { restoreState, restoreUnfinished, restoreDue, restoreStep } = restore;

/**
 * Starts (or resumes) the restore of `named`, a prefix like `backups/2026-11-28T054700Z/`, or of the newest complete
 * one (latest.json) when it is empty: only into an empty store, from a complete backup whose tables and columns this
 * release has. The caller arms the Alarm when it starts.
 */
export async function startRestore(storage: BackupStorage, bucket: R2Bucket | undefined, named: string, now: number): Promise<StartedRestore> {
  const started = await restore.startRestore(storage, bucket, named, now);
  if (started.ok) return { ok: true };
  return { ok: false, code: started.code === 'backup_unreadable' ? 'backup_unsupported' : started.code };
}

/**
 * The monthly restore drill (docs/backup.md "Restore drill"; @ziyixi/backup-kit drill.ts), in the scratch object
 * DRILL_OBJECT: starts (or resumes) a drill of the newest complete backup with this same restore, into that empty
 * object; null, or the start's refusal. The caller arms the scratch's Alarm on null.
 */
export function startHomeDrill(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): Promise<string | null> {
  return startDrill(restore, storage, bucket, now);
}

/** When the main object's next drill call is due: never before its first complete backup (backup_stale says that). */
export function homeDrillDue(storage: BackupStorage, bucket: R2Bucket | undefined, now: number): number {
  if ((backupStatus(storage, bucket).facts?.last_backup_at ?? null) === null) return Infinity;
  return drillDue(drillRecord(storage.kv), now);
}

function restoreView(state: RestoreState): BackupRestore {
  const parts = restore.restoreProgress(state);
  return {
    backup: state.backup, phase: state.phase, started_at: iso(state.started_at), finished_at: isoOrNull(state.finished_at),
    backup_created_at: state.backup_created_at, loaded_part_count: parts.loaded, part_count: parts.total,
    error_code: state.error_code,
    tables: (state.verification ?? []).map((item) => ({ table: item.name, expected_row_count: item.expected, restored_row_count: item.restored })),
  };
}

/**
 * GetBackupStatus: the daily job's facts, its second copy (`copy`, second-copy.ts, at `now`), its last verification and
 * the last restore into this store.
 */
export function backupStatusView(storage: BackupStorage, bucket: R2Bucket | undefined, copy: CopyFacts, now: number): BackupStatus {
  const facts = backupStatus(storage, bucket).facts;
  const state = restoreState(storage);
  // OPTIONAL fields added to a published message: written when known, left out otherwise (never null).
  const verification = homeVerification(facts?.verify);
  return {
    name: 'backupStatus',
    job: facts?.status ?? null,
    last_backup_at: isoOrNull(facts?.last_backup_at),
    last_backup: facts?.last_key ?? '',
    restore: state === undefined ? null : restoreView(state),
    second_copy: homeSecondCopy(copy, now),
    ...(verification === null ? {} : { verification }),
  };
}
