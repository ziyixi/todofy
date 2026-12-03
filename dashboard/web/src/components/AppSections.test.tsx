import { render, screen, within } from '@testing-library/react'
import type { OpsStatus, RegistryEntry } from '../../../worker/src/api-types.ts'
import watchOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-ok.json'
import watchDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json'
import { signalLabel } from '../lib/labels'
import { registry } from '../test/fixtures'
import { healthOf, SignalsSection, StatusNotices } from './AppSections'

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
