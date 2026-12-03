/**
 * An app's backup as 备份 and its page show it (docs/design.md "Home's pages"), from what the app itself reports:
 * ops-v1's `last_backup_at` and its backup signals (`backup_active`, `backup_failed`, `backup_stale`,
 * `backup_disabled`) and its verification's counters, and for Home its own GetBackupStatus. Nothing is inferred: an
 * app that reports no backup is 没有报告, not 正常.
 */
import type { AppDetail } from '../../../worker/src/api-types.ts'
import type { BackupStatus } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire'
import type { Tone } from './labels'

/** The state of an app that reports no backup. */
export const NOT_REPORTED = '没有报告'

export interface BackupState {
  readonly label: string
  readonly tone: Tone
  /** The last complete backup; null when none is reported. */
  readonly at: string | null
  /** One more line when the state needs it. */
  readonly note: string | null
}

/** An ops-v1 app's backup, from its last status. */
export function appBackup(card: AppDetail | undefined): BackupState {
  const status = card?.status ?? null
  const at = status?.last_backup_at ?? null
  if (status === null) return { label: '无法读取', tone: 'neutral', at: null, note: card?.reachable === false ? '应用状态读取失败。' : '还没有读到应用状态。' }
  const signal = (code: string) => status.signals.find((entry) => entry.code === code)
  const stale = signal('backup_stale')
  if (signal('backup_active')) return { label: '正在备份', tone: 'info', at, note: null }
  if (stale) return { label: '备份过旧', tone: stale.severity === 'critical' ? 'danger' : 'warn', at, note: null }
  if (signal('backup_failed')) return { label: '上次失败', tone: 'warn', at, note: at === null ? null : '之前的完整备份仍在。' }
  if (signal('backup_disabled')) return { label: '未启用', tone: 'neutral', at, note: null }
  if (at !== null) return { label: '正常', tone: 'ok', at, note: null }
  return { label: NOT_REPORTED, tone: 'neutral', at: null, note: '这个应用不报告备份。' }
}

/**
 * A backup verification's counters (Tasks, Personal MCP; contracts/ops-v1): the pages show them as one fact beside the
 * last backup, never as numbers among 全部计数.
 */
export const VERIFY_COUNTERS: ReadonlySet<string> = new Set(['backup_verify_at_ms', 'backup_verify_ok', 'backup_verify_backup_at_ms'])

/** The newest backup verification that ended, as an app reports it. */
export interface Verification {
  readonly passed: boolean
  /** When it ended. */
  readonly at: string
  /** When the backup it checked completed. */
  readonly backupAt: string
}

/** A counter's epoch milliseconds as a time; null when it is absent or no instant. */
function timeOf(value: number | undefined): string | null {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15 ? new Date(value).toISOString() : null
}

/** An ops-v1 app's newest verification from its last status; null when it reports none. */
export function appVerification(card: AppDetail | undefined): Verification | null {
  const status = card?.status ?? null
  if (status === null) return null
  const at = timeOf(status.counters.backup_verify_at_ms)
  const backupAt = timeOf(status.counters.backup_verify_backup_at_ms)
  if (at === null || backupAt === null) return null
  const failed = status.counters.backup_verify_ok !== 1 || status.signals.some((signal) => signal.code === 'backup_verify_failed')
  return { passed: !failed, at, backupAt }
}

/** An app whose status Home does not read (a site, an unmonitored entry): no backup Home could see. */
export const NO_STATUS: BackupState = { label: NOT_REPORTED, tone: 'neutral', at: null, note: 'Home 不读这个应用的状态，看不到它的备份。' }

/** Home's own daily backup (GetBackupStatus); undefined while it loads. */
export function homeBackup(status: BackupStatus | undefined): BackupState {
  if (status === undefined) return { label: '读取中', tone: 'neutral', at: null, note: null }
  const at = status.last_backup_at
  switch (status.job) {
    case null:
      return { label: '未配置', tone: 'neutral', at, note: '这个部署没有绑定备份桶，不做备份。' }
    case 'running':
      return { label: '正在备份', tone: 'info', at, note: null }
    case 'failed':
      return { label: '上次失败', tone: 'warn', at, note: '失败后每小时自动重试，最多 3 次。' }
    case 'never':
      return { label: '还没有备份', tone: 'neutral', at: null, note: null }
    case 'ok':
      return { label: '正常', tone: 'ok', at, note: null }
  }
}
