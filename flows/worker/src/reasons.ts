/**
 * The error reasons of the owner API (proto/flows/ui/v1/errors.proto, common/backup/v1 and common/errors/v1):
 * exhaustive so a new ErrorReason fails typecheck until mapped here.
 */
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { ErrorReason } from '@ziyixi/proto/flows/ui/v1/errors_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { MAX_BODY_BYTES } from './limits.ts';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

const entry = (code: Code, message: string, zh: string): ReasonEntry => ({ code, message, zh });

const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  INVALID_INPUT: entry(
    Code.INVALID_ARGUMENT,
    'a flow input is missing, unknown or malformed',
    '流程输入有误或缺少必填项',
  ),
  NOT_STARTABLE: entry(Code.FAILED_PRECONDITION, 'this flow starts on its own only', '这个流程只能自动触发'),
  FLOW_PAUSED: entry(Code.FAILED_PRECONDITION, 'this flow is paused', '这个流程已暂停'),
  DAILY_LIMIT: entry(Code.RESOURCE_EXHAUSTED, 'the flow reached its daily run limit', '今天的运行次数已达上限'),
  NOT_RETRYABLE: entry(Code.FAILED_PRECONDITION, 'this run cannot be retried', '这次运行已不能重试'),
  RESTORE_RUNNING: entry(
    Code.UNAVAILABLE,
    'a backup restore is running or did not finish',
    '正在从备份恢复，自动化过一会儿再来',
  ),
  STORE_NOT_EMPTY: entry(
    Code.FAILED_PRECONDITION,
    'a restore only loads into an empty store',
    '只能恢复到空存储，当前已有记录，没有做任何修改',
  ),
  BACKUP_NOT_FOUND: entry(
    Code.NOT_FOUND,
    'no complete backup by that name, none yet, or no backup bucket',
    '找不到这份完整备份（或还没有备份）',
  ),
  BACKUP_UNSUPPORTED: entry(
    Code.FAILED_PRECONDITION,
    'the backup is unreadable or newer than this release',
    '这份备份无法读取，或比当前版本新',
  ),
};

export const API = { domain: 'flows.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

export function flowsError(reason: Reason, message?: string): RpcError {
  const found = REASONS[reason];
  return new RpcError(found.code, reason, message ?? found.message);
}

export function bad(message: string): never {
  throw flowsError('BAD_REQUEST', message);
}
