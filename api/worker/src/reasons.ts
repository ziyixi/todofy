/**
 * The error reasons of the app (proto/api/ui/v1/errors.proto, common/backup/v1 and common/errors/v1), of its page's API
 * and of the entry programs call: each reason's google.rpc.Code, its developer message and its user-facing copy.
 * Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
import type { ErrorReason } from '@ziyixi/proto/api/ui/v1/errors_pb';
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { Code, RpcError, type RpcErrorInit } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { MAX_BODY_BYTES, PROGRAMS_MAX } from './limits.ts';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

const entry = (code: Code, message: string, zh: string): ReasonEntry => ({ code, message, zh });

const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  UNAUTHORIZED: entry(
    Code.UNAUTHENTICATED,
    'no valid login of the owner, and no valid key of a program (Authorization: Bearer <key>)',
    '未登录，或钥匙无效、已停用',
  ),
  NOT_GRANTED: entry(
    Code.PERMISSION_DENIED,
    "the program's key does not open this; the owner gives it on https://api.ziyixi.science",
    '这把钥匙不能做这件事，要在「程序入口」里先允许',
  ),
  PAGE_ONLY: entry(
    Code.PERMISSION_DENIED,
    "only the owner in person does this, on the app's page",
    '这件事只能由本人在网页上做',
  ),
  IDEMPOTENCY_KEY_REQUIRED: entry(
    Code.INVALID_ARGUMENT,
    'a call that changes something needs an Idempotency-Key header of 8 to 128 printable characters, new for each change and the same when the call is repeated',
    '会改东西的调用要带一个 Idempotency-Key 请求头',
  ),
  IDEMPOTENCY_KEY_REUSED: entry(
    Code.INVALID_ARGUMENT,
    'the Idempotency-Key was used for another call',
    '这个 Idempotency-Key 已经用在另一次调用上',
  ),
  ANSWER_UNKNOWN: entry(
    Code.ABORTED,
    'the call with this Idempotency-Key is running or ended without a known answer, and cannot be sent twice: read the state first',
    '用这个 Idempotency-Key 的那次调用还没有结果，先看看它有没有做成',
  ),
  RATE_LIMITED: entry(
    Code.RESOURCE_EXHAUSTED,
    'too many calls in this minute; wait as long as Retry-After says',
    '这一分钟里调用太多次了，稍等再试',
  ),
  PROGRAMS_FULL: entry(
    Code.FAILED_PRECONDITION,
    'there are as many programs as there can be',
    `最多 ${String(PROGRAMS_MAX)} 个程序，先删掉一个`,
  ),
  NOT_GRANTABLE: entry(
    Code.INVALID_ARGUMENT,
    'the grant names an app or a method that programs cannot be given',
    '这些权限里有程序用不了的应用或方法',
  ),
  FILE_NOT_DESCRIBED: entry(
    Code.INVALID_ARGUMENT,
    "a call that sends a file needs the file's SHA-256 in x-part-sha256 and its length in content-length",
    '发送文件的调用要带上文件的 SHA-256 和长度',
  ),
  RESTORE_RUNNING: entry(
    Code.UNAVAILABLE,
    'a backup restore is running or did not finish',
    '正在从备份恢复，过一会儿再来',
  ),
  STORE_NOT_EMPTY: entry(
    Code.FAILED_PRECONDITION,
    'a restore only loads into an empty store',
    '只能恢复到空的数据里，现在已经有程序，没有做任何修改',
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

/** The API's options: its name (ApiUiService's default_host), its bound and its reasons. */
export const API = { domain: 'api.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

/** An RpcError of `reason`. */
export function apiError(reason: Reason, init?: RpcErrorInit): RpcError {
  const { code, message } = REASONS[reason];
  return new RpcError(code, reason, message, init);
}
