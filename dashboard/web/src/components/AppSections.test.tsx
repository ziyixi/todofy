import { render, screen, within } from '@testing-library/react'
import type { OpsStatus, RegistryEntry } from '../../../worker/src/api-types.ts'
import watchOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-ok.json'
import watchDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json'
import { appBackup, appVerification } from '../lib/backup'
import { signalLabel } from '../lib/labels'
import { registry } from '../test/fixtures'
import { BackupSection, healthOf, SignalsSection, StatusNotices } from './AppSections'

const NOW = new Date('2026-10-01T14:05:00Z')
const WATCH = registry().entries.find((entry) => entry.id === 'watch') as RegistryEntry

const card = (status: OpsStatus) => ({ entry: status.app, reachable: true, checked_at: status.generated_at, error: null, consecutive_failures: 0, status, status_at: status.generated_at })

function show(status: OpsStatus) {
  render(<SignalsSection entry={WATCH} card={card(status)} state={undefined} now={NOW} />)
}

describe("信号 on the watch app's page", () => {
  it('shows its healthy modes as usual and every counter by name, never a raw code', () => {
    show(watchOk as unknown as OpsStatus)
    const modes = screen.getByRole('list', { name: '运行模式' })
    expect(within(modes).getByText(/通知 Tasks：开/)).toBeInTheDocument()
    expect(within(modes).queryByText('（非常规）')).toBeNull()
    for (const code of Object.keys(watchOk.counters)) expect(screen.queryByText(new RegExp(`^${code}\\b`))).toBeNull()
    expect(within(screen.getByLabelText('计数')).getByText('今日交给 Tasks')).toBeInTheDocument()
    expect(screen.getByText('没有活动信号。')).toBeInTheDocument()
  })

  it('names its signals in Chinese, the code kept out of the text', () => {
    show(watchDegraded as unknown as OpsStatus)
    for (const signal of watchDegraded.signals) expect(signalLabel(signal.code)).not.toBe(signal.code)
    const signals = screen.getByRole('list', { name: '当前信号' })
    expect(within(signals).getByText('有监视已失效')).toBeInTheDocument()
    expect(within(signals).getByText('调度已停止')).toBeInTheDocument()
    for (const signal of watchDegraded.signals) expect(signals).not.toHaveTextContent(signal.code)
  })
})

describe("the app page's status", () => {
  it("words an app's own health, and says when Home could not read it", () => {
    const status = watchOk as unknown as OpsStatus
    expect(healthOf(status)).toEqual({ label: '正常', tone: 'ok' })
    expect(healthOf({ ...status, health: 'degraded' })).toEqual({ label: '降级', tone: 'warn' })
    render(<StatusNotices card={{ ...card(status), reachable: false, error: 'timeout', consecutive_failures: 2 }} now={NOW} />)
    expect(screen.getByText(/最近一次读取应用状态失败：.*（连续 2 次）/)).toBeInTheDocument()
  })
})

describe('备份 of an app that verifies its backups', () => {
  /** A synthetic Tasks status (the watch app's fixture under Tasks' name) with the verification's counters. */
  const verifying = (counters: Record<string, number> = {}) =>
    ({ ...watchOk, app: 'tasks', counters: { ...watchOk.counters, ...counters } }) as unknown as OpsStatus
  const showBoth = (status: OpsStatus) => {
    const detail = card(status)
    render(
      <>
        <SignalsSection entry={WATCH} card={detail} state={undefined} now={NOW} />
        <BackupSection backup={appBackup(detail)} verification={appVerification(detail)} now={NOW} />
      </>,
    )
  }

  it('shows the last verification as one fact beside the last backup, not as raw counters', () => {
    const verified = Date.parse('2026-10-01T13:00:00Z')
    const backedUp = Date.parse(watchOk.last_backup_at)
    showBoth(verifying({ backup_verify_at_ms: verified, backup_verify_ok: 1, backup_verify_backup_at_ms: backedUp }))
    for (const code of ['backup_verify_at_ms', 'backup_verify_ok', 'backup_verify_backup_at_ms']) expect(screen.queryByText(new RegExp(code))).toBeNull()
    // No epoch milliseconds as a grouped number either, and no counter of it under 全部计数.
    expect(screen.queryByText(/\d{1,3}(,\d{3}){4}/)).toBeNull()
    expect(within(screen.getByLabelText('计数')).queryByText(/校验/)).toBeNull()
    const fact = screen.getByText('备份校验').closest('.fact') as HTMLElement
    expect(within(fact).getByText(/已校验，未演练/)).toBeInTheDocument()
    expect(fact.querySelector('time')).toHaveAttribute('datetime', new Date(verified).toISOString())
    expect(fact).not.toHaveTextContent('不是最新')
  })

  it('says when the last verification failed, and when it checked an older backup', () => {
    showBoth(verifying({ backup_verify_at_ms: Date.parse('2026-10-01T13:00:00Z'), backup_verify_ok: 0, backup_verify_backup_at_ms: 1 }))
    const fact = screen.getByText('备份校验').closest('.fact') as HTMLElement
    expect(fact).toHaveTextContent('校验未通过')
    expect(fact).toHaveTextContent('校验的不是最新一份')
  })

  it('has no verification fact before the first one ends', () => {
    showBoth(verifying())
    expect(screen.queryByText('备份校验')).toBeNull()
    expect(screen.queryByText(/校验|演练/)).toBeNull()
  })
})
