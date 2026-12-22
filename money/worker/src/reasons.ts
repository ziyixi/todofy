/**
 * The error reasons of the owner API (proto/money/ui/v1/errors.proto, common/backup/v1 and common/errors/v1): each reason's
 * google.rpc.Code, its developer message and its user-facing copy. Shared by the Worker's front (http.ts) and
 * MoneyState's transcoder (api.ts). Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { ErrorReason } from '@ziyixi/proto/money/ui/v1/errors_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, statusResponses, type ReasonEntry } from '@ziyixi/worker-kit/status';

/** ErrorInfo.domain: the API's name (MoneyUiService's default_host). */
export const API_DOMAIN = 'money.ziyixi.science';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

export const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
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

/** An RpcError of `reason`. */
export function moneyError(reason: Reason, message?: string): RpcError {
  const entry = REASONS[reason];
  return new RpcError(entry.code, reason, message ?? entry.message);
}

/** The LocalizedMessage of a reason, and the Status response for the Worker's own refusals (worker-kit). */
export const { localize, errorResponse } = statusResponses(API_DOMAIN, REASONS);
