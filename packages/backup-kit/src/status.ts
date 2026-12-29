/**
 * What an app's BackupService answers (proto/common/backup/v1): common.backup.v1's wire JSON made from the kit's
 * records, so every app writes the same shape from the same facts. The kit does not depend on @ziyixi/proto: these
 * types are structural copies of the generated wire types, and an app hands the view to its transcoder through those
 * types (`fromWire`), so its typecheck and its read hold the view to the IDL.
 *
 * Unset values are left out, as the wire profile writes them: a time before the first backup, an empty error code, a
 * count of 0.
 */
import type { FilesRestore } from './files.ts';
import type { RestoreRefusal, RestoreState } from './restore.ts';
import type { VerifiedBackup } from './verify.ts';
import type { BackupFacts } from './job.ts';

/** common.backup.v1.BackupTableCount: one table's rows, in the manifest and in the store. */
export interface TableCountView {
  readonly table: string;
  readonly expected_row_count?: number;
  readonly restored_row_count?: number;
}

/** common.backup.v1.BackupObjectCount: the objects a backup copies besides its rows, after a restore. */
export interface ObjectCountView {
  readonly restored_count?: number;
  readonly present_count?: number;
  readonly missing_count?: number;
  readonly mismatched_count?: number;
}

/** common.backup.v1.BackupRestore: a restore into the store and, once it ended, its verification. */
export interface RestoreView {
  readonly backup: string;
  readonly state: 'running' | 'succeeded' | 'failed';
  readonly start_time: string;
  readonly end_time?: string;
  readonly backup_time?: string;
  readonly loaded_part_count?: number;
  readonly part_count?: number;
  readonly error_code?: string;
  readonly tables?: readonly TableCountView[];
  readonly schema_version?: number;
  readonly resume_time?: string;
  readonly objects?: ObjectCountView;
}

/** common.backup.v1.SecondCopy: the copy of the newest backup in Storage (@ziyixi/backup-copy's facts). */
export interface SecondCopyView {
  readonly state: 'not_configured' | 'waiting' | 'copying' | 'succeeded' | 'failed';
  readonly copy_time?: string;
  readonly backup_time?: string;
  readonly error_code?: string;
  readonly stale?: boolean;
  readonly missing_file_count?: number;
}

/** common.backup.v1.BackupVerification: the newest verification that ended. */
export interface VerificationView {
  readonly result: 'passed' | 'failed';
  readonly end_time: string;
  readonly backup_time: string;
}

/** common.backup.v1.BackupStatus: the singleton GetBackupStatus and RestoreBackup answer. */
export interface BackupStatusView {
  readonly name: 'backupStatus';
  readonly state: 'unconfigured' | 'never' | 'running' | 'succeeded' | 'failed';
  readonly last_backup_time?: string;
  readonly last_backup?: string;
  readonly restore?: RestoreView;
  readonly second_copy?: SecondCopyView;
  readonly verification?: VerificationView;
}

/** A time as the wire profile writes it: RFC 3339 UTC, no fraction for a whole second, else milliseconds. */
export function wireTime(ms: number): string {
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

const JOB_STATES = { never: 'never', running: 'running', ok: 'succeeded', failed: 'failed' } as const;
const RESTORE_STATES = { running: 'running', done: 'succeeded', failed: 'failed' } as const;

/**
 * The status from the daily job's facts (null: no bucket bound, `unconfigured`) and what else the app keeps: its last
 * restore, its second copy and its newest verification, each left out when the app has none.
 */
export function backupStatusView(
  facts: BackupFacts | null,
  more: {
    readonly restore?: RestoreView | null;
    readonly second_copy?: SecondCopyView | null;
    readonly verification?: VerificationView | null;
  } = {},
): BackupStatusView {
  return {
    name: 'backupStatus',
    state: facts === null ? 'unconfigured' : JOB_STATES[facts.status],
    ...(facts?.last_backup_at == null ? {} : { last_backup_time: wireTime(facts.last_backup_at) }),
    ...(facts === null || facts.last_key === '' ? {} : { last_backup: facts.last_key }),
    ...(more.restore ? { restore: more.restore } : {}),
    ...(more.second_copy ? { second_copy: more.second_copy } : {}),
    ...(more.verification ? { verification: more.verification } : {}),
  };
}

/**
 * The kit's restore (sqlRestore) as common.backup.v1.BackupRestore: `parts` is its restoreProgress. Tables are the
 * verification's, once the restore ended.
 */
export function restoreView(
  state: RestoreState,
  parts: { readonly loaded: number; readonly total: number },
): RestoreView {
  const backupTime = Date.parse(state.backup_created_at);
  const objects = state.files ? objectCounts(state.files) : {};
  return {
    backup: state.backup,
    state: RESTORE_STATES[state.phase],
    start_time: wireTime(state.started_at),
    ...(state.finished_at === null ? {} : { end_time: wireTime(state.finished_at) }),
    ...(Number.isFinite(backupTime) ? { backup_time: wireTime(backupTime) } : {}),
    ...(parts.loaded > 0 ? { loaded_part_count: parts.loaded } : {}),
    ...(parts.total > 0 ? { part_count: parts.total } : {}),
    ...(Object.keys(objects).length === 0 ? {} : { objects }),
    ...(state.error_code === '' ? {} : { error_code: state.error_code }),
    ...(state.verification === null || state.verification.length === 0
      ? {}
      : { tables: state.verification.map(tableCount) }),
  };
}

const objectCounts = ({ restored, present, missing, mismatched }: FilesRestore): ObjectCountView => ({
  ...(restored > 0 ? { restored_count: restored } : {}),
  ...(present > 0 ? { present_count: present } : {}),
  ...(missing > 0 ? { missing_count: missing } : {}),
  ...(mismatched > 0 ? { mismatched_count: mismatched } : {}),
});

/** One table's counts, its zero counts left out. */
export function tableCount(item: {
  readonly name: string;
  readonly expected: number;
  readonly restored: number;
}): TableCountView {
  return {
    table: item.name,
    ...(item.expected > 0 ? { expected_row_count: item.expected } : {}),
    ...(item.restored > 0 ? { restored_row_count: item.restored } : {}),
  };
}

/** @ziyixi/backup-copy's CopyFacts, as far as the view reads them. */
export interface CopyFactsLike {
  readonly status: 'not_configured' | 'waiting' | 'copying' | 'ok' | 'failed';
  readonly copied_at: number | null;
  readonly backup_at: number | null;
  readonly code: string | null;
  readonly missing?: number;
}

/** The second copy from @ziyixi/backup-copy's facts and whether it is stale (its `second_copy_stale` warning). */
export function secondCopyView(copy: CopyFactsLike, stale: boolean): SecondCopyView {
  return {
    state: copy.status === 'ok' ? 'succeeded' : copy.status,
    ...(copy.copied_at === null ? {} : { copy_time: wireTime(copy.copied_at) }),
    ...(copy.backup_at === null ? {} : { backup_time: wireTime(copy.backup_at) }),
    ...(copy.code === null ? {} : { error_code: copy.code }),
    ...(stale ? { stale } : {}),
    ...(copy.missing ? { missing_file_count: copy.missing } : {}),
  };
}

/** The newest verification that ended (`verifyEnd`'s record); null before the first. */
export function verificationView(
  last: Pick<VerifiedBackup, 'finished_at' | 'backup_at' | 'code'> | null | undefined,
): VerificationView | null {
  if (last === null || last === undefined) return null;
  return {
    result: last.code === null ? 'passed' : 'failed',
    end_time: wireTime(last.finished_at),
    backup_time: wireTime(last.backup_at),
  };
}

/**
 * RestoreBackup's refusals as common.backup.v1 reasons (a request's own fault is common.errors.v1's BAD_REQUEST) and
 * their google.rpc.Code numbers: INVALID_ARGUMENT 3, NOT_FOUND 5, FAILED_PRECONDITION 9, UNAVAILABLE 14 (a restore that
 * runs ends; repeating the request later is fine). A backup whose manifest this release cannot read is unsupported.
 */
export const RESTORE_REFUSALS: Readonly<
  Record<RestoreRefusal, { readonly reason: RestoreReason; readonly code: 3 | 5 | 9 | 14 }>
> = {
  invalid_backup: { reason: 'BAD_REQUEST', code: 3 },
  backup_not_found: { reason: 'BACKUP_NOT_FOUND', code: 5 },
  backup_unreadable: { reason: 'BACKUP_UNSUPPORTED', code: 9 },
  backup_unsupported: { reason: 'BACKUP_UNSUPPORTED', code: 9 },
  store_not_empty: { reason: 'STORE_NOT_EMPTY', code: 9 },
  restore_running: { reason: 'RESTORE_RUNNING', code: 14 },
};

/** The reasons RestoreBackup refuses with: common.backup.v1.ErrorReason's, and common.errors.v1's BAD_REQUEST. */
export type RestoreReason =
  'BAD_REQUEST' | 'RESTORE_RUNNING' | 'STORE_NOT_EMPTY' | 'BACKUP_NOT_FOUND' | 'BACKUP_UNSUPPORTED';
