/**
 * The error reasons of the owner API (proto/piano/ui/v1/errors.proto, common/backup/v1 and common/errors/v1): each
 * reason's google.rpc.Code, its developer message and its user-facing copy. Exhaustive: a new ErrorReason fails the
 * typecheck until it is mapped here.
 */
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import type { ErrorReason } from '@ziyixi/proto/piano/ui/v1/errors_pb';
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
  FILE_TOO_LARGE: entry(
    Code.INVALID_ARGUMENT,
    'the files are empty, too many or too large',
    '文件是空的、太多，或合起来超过 256 MB',
  ),
  SHELF_FULL: entry(
    Code.FAILED_PRECONDITION,
    'the shelf is full, the deleted pieces counted',
    '谱架满了：最多 1000 首，删掉的曲子 30 天后才腾出位置',
  ),
  PARTS_MISSING: entry(Code.FAILED_PRECONDITION, 'parts of the files are missing', '文件还没有传完'),
  WRONG_STATE: entry(
    Code.FAILED_PRECONDITION,
    'the piece is not in a state for this',
    '这首曲子现在不能这样做，刷新看看',
  ),
  NOTES_FULL: entry(
    Code.FAILED_PRECONDITION,
    'the piece holds as many lines or passages as it can',
    '这首曲子的笔迹或段落已经满了，先擦掉一些',
  ),
  COUNTS_FULL: entry(
    Code.FAILED_PRECONDITION,
    'the piece holds the practice counts of as many devices or days as it can',
    '在太多台设备上练过这首曲子，这台设备练了多久记不进去了',
  ),
  RESTORE_RUNNING: entry(
    Code.UNAVAILABLE,
    'a backup restore is running or did not finish',
    '正在从备份恢复，过一会儿再来',
  ),
  STORE_NOT_EMPTY: entry(
    Code.FAILED_PRECONDITION,
    'a restore only loads into an empty store',
    '只能恢复到空的谱架，现在的谱架有曲子，没有做任何修改',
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

/** The API's options: its name (PianoUiService's default_host), its bound and its reasons. */
export const API = { domain: 'piano.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

/** An RpcError of `reason`. */
export function pianoError(reason: Reason, message?: string): RpcError {
  const found = REASONS[reason];
  return new RpcError(found.code, reason, message ?? found.message);
}
