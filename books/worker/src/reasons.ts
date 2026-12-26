/**
 * The error reasons of the owner API and the converter's (proto/books/ui/v1/errors.proto, proto/books/convert/v1,
 * common/backup/v1 and common/errors/v1): each reason's google.rpc.Code, its developer message and its user-facing copy.
 * Exhaustive: a new ErrorReason fails the typecheck until it is mapped here.
 */
import type { ErrorReason as ConvertReason } from '@ziyixi/proto/books/convert/v1/books_convert_service_pb';
import type { ErrorReason } from '@ziyixi/proto/books/ui/v1/errors_pb';
import type { ErrorReason as BackupReason } from '@ziyixi/proto/common/backup/v1/errors_pb';
import type { CommonReason } from '@ziyixi/proto/common/errors/v1/errors_pb';
import { Code, RpcError } from '@ziyixi/proto/rpc-status';
import { COMMON_REASONS, type ReasonEntry } from '@ziyixi/worker-kit/status';
import { MAX_BODY_BYTES } from './limits.ts';

export type Reason = Exclude<
  keyof typeof ErrorReason | keyof typeof ConvertReason | keyof typeof BackupReason | keyof typeof CommonReason,
  'UNSPECIFIED'
>;

const entry = (code: Code, message: string, zh: string): ReasonEntry => ({ code, message, zh });

const REASONS: Readonly<Record<Reason, ReasonEntry>> = {
  ...COMMON_REASONS,
  FILE_TOO_LARGE: entry(Code.INVALID_ARGUMENT, 'the file is empty or too large', '文件是空的，或超过 512 MB'),
  SHELF_FULL: entry(Code.FAILED_PRECONDITION, 'the shelf is full', '书架满了，先删掉一些书'),
  PARTS_MISSING: entry(Code.FAILED_PRECONDITION, 'parts of the file are missing', '文件还没有传完'),
  WRONG_STATE: entry(Code.FAILED_PRECONDITION, 'the book is not in a state for this', '这本书现在不能这样做，刷新看看'),
  SHELF_CHANGED: entry(Code.ABORTED, 'the shelf changed since it was read', '书架在另一台设备上改过了，请再试一次'),
  TOO_MANY_MARKS: entry(Code.FAILED_PRECONDITION, 'the book holds as many marks as it can', '这本书的划线满 2000 条了'),
  ADDRESS_REFUSED: entry(
    Code.INVALID_ARGUMENT,
    'the shelf does not fetch from this address',
    '这个网址取不了，要一个能公开打开的 http 或 https 网址',
  ),
  LEASE_LOST: entry(Code.ABORTED, 'the lease ended or the book is gone', '这本书已不归这次转换'),
  FILES_MISSING: entry(Code.FAILED_PRECONDITION, 'fewer files are here than were sent', '转换好的文件不全'),
  PAGE_UNREADABLE: entry(Code.ABORTED, 'the model gave no usable reading of the page', '这一页没有认出来'),
  READER_AWAY: entry(Code.UNAVAILABLE, 'no model can read pages just now', '现在没有模型能认字，过一会儿再试'),
  READING_LIMIT: entry(Code.RESOURCE_EXHAUSTED, 'the money for reading pages is spent', '这一期认扫描书的额度用完了'),
  RESTORE_RUNNING: entry(
    Code.UNAVAILABLE,
    'a backup restore is running or did not finish',
    '正在从备份恢复，书架过一会儿再来',
  ),
  STORE_NOT_EMPTY: entry(
    Code.FAILED_PRECONDITION,
    'a restore only loads into an empty store',
    '只能恢复到空的书架，现在的书架有书，没有做任何修改',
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

/** The API's options: its name (BooksUiService's default_host), its bound and its reasons. */
export const API = { domain: 'books.ziyixi.science', maxBodyBytes: MAX_BODY_BYTES, reasons: REASONS };

/** An RpcError of `reason`. */
export function booksError(reason: Reason, message?: string): RpcError {
  const found = REASONS[reason];
  return new RpcError(found.code, reason, message ?? found.message);
}

export function bad(message: string): never {
  throw booksError('BAD_REQUEST', message);
}
