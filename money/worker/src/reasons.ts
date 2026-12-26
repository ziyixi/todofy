/**
 * The error reasons of the owner API (proto/money/ui/v1/errors.proto, common/backup/v1 and common/errors/v1): each reason's
 * google.rpc.Code, its developer message and its user-facing copy. Shared by the Worker (index.ts) and MoneyState
 * (state.ts). Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { ErrorReason } from '@ziyixi/proto/money/ui/v1/errors_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { MAX_BODY_BYTES } from './limits.ts';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  DAY_OUTSIDE_RANGE: {
    code: Code.INVALID_ARGUMENT,
    message: 'an imported transaction is outside the imported days',
    zh: '有交易的日期不在这次导入的范围里',
  },
  TOO_MANY_TRANSACTIONS: {
    code: Code.INVALID_ARGUMENT,
    message: 'the import holds more transactions than one call may',
    zh: '一次最多导入 2000 笔，请把日期范围分小一些',
  },
  INVALID_BALANCE_ROW: {
    code: Code.INVALID_ARGUMENT,
    message: 'a staged account balance row breaks its rules',
    zh: '余额文件中有记录的日期、账户、类型或金额不合法',
  },
  DUPLICATE_BALANCE_KEY: {
    code: Code.INVALID_ARGUMENT,
    message: 'two staged account balance rows share the same key',
    zh: '余额文件中存在重复的记录（同一天、账户、尾号与类型）',
  },
  TOO_MANY_BALANCES: {
    code: Code.INVALID_ARGUMENT,
    message: 'the staged balance import exceeds the row limit',
    zh: '一次最多导入 100,000 条账户余额记录',
  },
  BALANCE_IMPORT_STALE: {
    code: Code.ABORTED,
    message: 'preview the current account balances before confirming the import',
    zh: '余额预览已过期，请刷新预览后再确认',
  },
  IMPORT_SESSION_NOT_FOUND: {
    code: Code.NOT_FOUND,
    message: 'the staged balance import session was not found or has expired',
    zh: '导入预览会话不存在或已过期，请重新选择文件',
  },
  RESTORE_RUNNING: {
    code: Code.UNAVAILABLE,
    message: 'a backup restore is running or did not finish',
    zh: '正在从备份恢复（或恢复没有完成），账本暂时不能读写',
  },
  STORE_NOT_EMPTY: {
    code: Code.FAILED_PRECONDITION,
    message: 'a restore only loads into an empty store',
    zh: '只能恢复到空的账本；现在的账本已有数据，没有做任何修改',
  },
  BACKUP_NOT_FOUND: {
    code: Code.NOT_FOUND,
    message: 'no complete backup by that name, none yet, or no backup bucket',
    zh: '找不到这份完整备份（或还没有备份）',
  },
  BACKUP_UNSUPPORTED: {
    code: Code.FAILED_PRECONDITION,
    message: 'the backup is unreadable or newer than this release',
    zh: '这份备份无法读取，或比当前版本新',
  },
};

/** The owner API's options: its name (MoneyUiService's default_host), its bound and its reasons. */
export const API = { domain: 'money.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

/** An RpcError of `reason`. Metadata carries safe codes/indices only, never private data. */
export function moneyError(reason: Reason, message?: string, metadata?: Readonly<Record<string, string>>): RpcError {
  const entry = REASONS[reason];
  return new RpcError(entry.code, reason, message ?? entry.message, metadata === undefined ? {} : { metadata });
}
