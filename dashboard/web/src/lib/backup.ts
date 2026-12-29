/**
 * An app's backup as 备份 and its page show it (docs/design.md "Home's pages"), from what the app itself reports:
 * ops-v1's `last_backup_at` and its backup signals (`backup_active`, `backup_failed`, `backup_stale`),
 * and for Home its own GetBackupStatus (common.backup.v1); its second copy and newest verification as GetBackupOverview
 * answers them (components/AppSections.tsx BackupExtraFacts). Nothing is inferred: an app that reports no backup is
 * 没有报告, not 正常.
 */
import type { AppDetail } from '../../../worker/src/api-types.ts';
import type { BackupStatus, SecondCopy } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { Tone } from './labels';

/** The state of an app that reports no backup. */
export const NOT_REPORTED = '没有报告';

export interface BackupState {
  readonly label: string;
  readonly tone: Tone;
  /** The last complete backup; null when none is reported, or when nobody knows (`unread`). */
  readonly at: string | null;
  /** Its state was not read. */
  readonly unread?: true;
  /** One more line when the state needs it. */
  readonly note: string | null;
}

/** An ops-v1 app's backup, from its last status. */
export function appBackup(card: AppDetail | undefined): BackupState {
  const status = card?.status ?? null;
  const at = status?.last_backup_at ?? null;
  if (status === null)
    return {
      label: '无法读取',
      tone: 'neutral',
      at: null,
      unread: true,
      note: card?.reachable === false ? '应用状态读取失败。' : '还没有读到应用状态。',
    };
  const signal = (code: string) => status.signals.find((entry) => entry.code === code);
  if (signal('backup_active')) return { label: '正在备份', tone: 'info', at, note: null };
  if (signal('backup_stale')) return { label: '备份过旧', tone: 'warn', at, note: null };
  if (signal('backup_failed'))
    return { label: '上次失败', tone: 'warn', at, note: at === null ? null : '之前的完整备份仍在。' };
  if (at !== null) return { label: '正常', tone: 'ok', at, note: null };
  return { label: NOT_REPORTED, tone: 'neutral', at: null, note: '这个应用不报告备份。' };
}

/** A second copy that failed, is too old or lost files: 备份 names its app, and the app's facts say which (CopyWords). */
export const copyTroubled = (copy: SecondCopy | undefined): boolean =>
  copy !== undefined &&
  (Boolean(copy.error_code) || copy.state === 'failed' || copy.stale === true || (copy.missing_file_count ?? 0) > 0);

/**
 * The counters of a backup's verification and second copy (contracts/ops-v1): times as epoch milliseconds, which the
 * pages show as facts under 备份 (GetBackupOverview reads them), never as numbers among 全部计数.
 */
export const BACKUP_FACT_COUNTERS: ReadonlySet<string> = new Set([
  'backup_verify_at_ms',
  'backup_verify_ok',
  'backup_verify_backup_at_ms',
  'second_copy_at_ms',
  'second_copy_backup_at_ms',
]);

/** An app whose status Home does not read (a site, an unmonitored entry): no backup Home could see. */
export const NO_STATUS: BackupState = {
  label: NOT_REPORTED,
  tone: 'neutral',
  at: null,
  note: 'Home 不读这个应用的状态，看不到它的备份。',
};

/** Home's own daily backup (GetBackupStatus); undefined while it loads, or when it could not be read (`failed`). */
export function homeBackup(status: BackupStatus | undefined, failed = false): BackupState {
  if (status === undefined)
    return failed
      ? { label: '无法读取', tone: 'neutral', at: null, unread: true, note: '这次没有读到它的备份状态。' }
      : { label: '读取中', tone: 'neutral', at: null, unread: true, note: null };
  const at = status.last_backup_time ?? null;
  switch (status.state) {
    case 'unconfigured':
      return { label: '未配置', tone: 'neutral', at, note: '这个部署没有绑定备份桶，不做备份。' };
    case 'running':
      return { label: '正在备份', tone: 'info', at, note: null };
    case 'failed':
      return { label: '上次失败', tone: 'warn', at, note: '失败后每小时自动重试，直到第二天的备份接替它。' };
    case 'never':
      return { label: '还没有备份', tone: 'neutral', at: null, note: null };
    case 'succeeded':
      return { label: '正常', tone: 'ok', at, note: null };
    case undefined:
      // A state this build does not know (read leniently): nothing is inferred.
      return { label: NOT_REPORTED, tone: 'neutral', at, note: null };
  }
}
