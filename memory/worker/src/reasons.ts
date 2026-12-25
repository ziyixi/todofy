/**
 * The error reasons of the owner API (proto/memory/ui/v1/errors.proto, common/backup/v1 and common/errors/v1): each
 * reason's google.rpc.Code, its developer message (which an assistant is told) and its user-facing copy. Shared by the
 * Worker (index.ts) and MemoryState (state.ts). Exhaustive: a new ErrorReason fails the typecheck until it is here.
 */
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { ErrorReason } from '@ziyixi/proto/memory/ui/v1/errors_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { MAX_BODY_BYTES } from './limits.ts';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  LOOKS_SECRET: {
    code: Code.INVALID_ARGUMENT,
    message: 'the text holds what looks like a password, a key, a token or a card number; it was not saved',
    zh: '内容里像是有密码、密钥、令牌或卡号，没有保存',
  },
  TOPICS_FULL: {
    code: Code.INVALID_ARGUMENT,
    message: 'there are too many topics; use one of those the list shows',
    zh: '主题已经够多了，请用已有的一个',
  },
  MEMORIES_FULL: {
    code: Code.FAILED_PRECONDITION,
    message: 'the memory is full; the owner deletes what is retired on the page',
    zh: '记忆已经存满，请先在页面上删掉已作废的',
  },
  ETAG_MISMATCH: {
    code: Code.ABORTED,
    message: 'the memory changed since it was read',
    zh: '这条记忆刚被别处改过，请刷新后再试',
  },
  REVISION_NOT_FOUND: {
    code: Code.NOT_FOUND,
    message: 'the memory has no such revision',
    zh: '找不到这个旧版本',
  },
  LINK_TARGET_NOT_FOUND: {
    code: Code.INVALID_ARGUMENT,
    message: 'one or more target memory_ids do not exist; check memory_look({}) for valid names',
    zh: '关联的目标记忆不存在，请检查名称',
  },
  DREAM_INVARIANT_VIOLATION: {
    code: Code.FAILED_PRECONDITION,
    message: 'this Memory Dream operation violates a safety invariant; ask the owner instead',
    zh: '这项自动整理违反了安全约束，需要由你本人确认',
  },
  DREAM_ID_CONFLICT: {
    code: Code.ABORTED,
    message: 'this dream_id was already applied with different request content',
    zh: '这次整理编号已被用于不同的内容，请使用新编号重试',
  },
  RESTORE_RUNNING: {
    code: Code.UNAVAILABLE,
    message: 'a backup restore is running or did not finish',
    zh: '正在从备份恢复（或恢复没有完成），记忆暂时不能读写',
  },
  STORE_NOT_EMPTY: {
    code: Code.FAILED_PRECONDITION,
    message: 'a restore only loads into an empty store',
    zh: '只能恢复到空的记忆库；现在已有内容，没有做任何修改',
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

/** The API's options: its name (MemoryUiService's default_host), its bound and its reasons. */
export const API = { domain: 'memory.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

/** An RpcError of `reason`. */
export function memoryError(reason: Reason, message?: string): RpcError {
  const entry = REASONS[reason];
  return new RpcError(entry.code, reason, message ?? entry.message);
}
