import { screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { OpsStatus } from '../../../worker/src/api-types.ts'
import { backupStatus, healthy, status, type Scenario } from '../test/fixtures'
import { freezeClock, renderApp, serve, PATHS } from '../test/harness'

/** mail-hero's backup past its age, Todofy's last job failed, the watch app reports none, Fleet unread. */
function mixed(): Scenario {
  const base = healthy()
  const snapshot = (entry: string, value: OpsStatus) => ({
    entry, reachable: true, checked_at: value.generated_at, error: null, consecutive_failures: 0, status: value, status_at: value.generated_at,
  })
  const stale: OpsStatus = { ...status.mailHeroOk, signals: [{ code: 'backup_stale', severity: 'critical', metrics: {}, since: '2026-09-26T03:10:00.000Z' }] }
  const failed: OpsStatus = { ...status.todofyOk, signals: [{ code: 'backup_failed', severity: 'warning', metrics: {}, since: '2026-09-29T10:00:00.000Z' }] }
  const silent: OpsStatus = { ...status.mailHeroOk, app: 'watch', signals: [], last_backup_at: null }
  return {
    ...base,
    backup: backupStatus({ job: null, last_backup_at: null, last_backup: '' }),
    ops: { ...base.ops, apps: [snapshot('mail-hero', stale), snapshot('todofy', failed), snapshot('watch', silent)] },
  }
}

describe('备份', () => {
  it("shows each app's backup as it reports it, in 应用's order, Home's own last", async () => {
    freezeClock()
    const calls = serve(mixed())
    renderApp('#/backups')
    expect(await screen.findByRole('heading', { level: 1, name: '备份' })).toBeInTheDocument()
    const grid = await screen.findByRole('list', { name: '各应用的备份' })
    const cards = within(grid).getAllByRole('region')
    const order = cards.map((card) => card.getAttribute('aria-labelledby'))
    expect(order.slice(0, 2)).toEqual(['backup-mail-hero-title', 'backup-todofy-title'])
    expect(order.at(-1)).toBe('backup-home-title')
    const mail = within(grid).getByRole('region', { name: 'Mail Hero' })
    expect(within(mail).getByText('备份过旧')).toBeInTheDocument()
    expect(within(mail).getByRole('link', { name: 'Mail Hero' })).toHaveAttribute('href', '#/apps/mail-hero')
    expect(within(mail).getByText('上次完整备份').nextElementSibling?.querySelector('time')).toHaveAttribute('dateTime', status.mailHeroOk.last_backup_at)
    // One layout on every card: the time always under its label.
    for (const card of cards) expect(card.querySelector('.facts')).toHaveClass('facts-stacked')
    const todofy = within(grid).getByRole('region', { name: 'Todofy' })
    expect(within(todofy).getByText('上次失败')).toBeInTheDocument()
    expect(within(todofy).getByText('之前的完整备份仍在。')).toBeInTheDocument()
    // Home's own: no bucket, so nothing is backed up, said plainly.
    const own = within(grid).getByRole('region', { name: '个人控制台' })
    expect(within(own).getByText('未配置')).toBeInTheDocument()
    expect(within(own).getByText('这个部署没有绑定备份桶，不做备份。')).toBeInTheDocument()
    await waitFor(() => expect(calls.some((call) => call.path === PATHS.backupStatus)).toBe(true))
  })

  it('names the apps that report no backup once, and counts what needs a look', async () => {
    freezeClock()
    serve(mixed())
    renderApp('#/backups')
    expect(await screen.findByText(/^不报告备份：网页监视。$/)).toBeInTheDocument()
    // Every app of 应用 is either a card or named here, with why (Storage and the Newsletter console report through their
    // own Ops entrypoints: they are cards).
    const unlisted = screen.getByRole('list', { name: '没有列出的应用' })
    expect(within(unlisted).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      '不报告备份：网页监视。', 'Home 不读状态：个人网站。',
    ])
    expect(within(screen.getByRole('list', { name: '各应用的备份' })).queryByRole('region', { name: '网页监视' })).toBeNull()
    const numbers = screen.getByLabelText('备份概况')
    expect(within(numbers).getAllByRole('term').map((term) => term.textContent)).toEqual(['有备份记录', '过旧或失败'])
    expect(within(numbers).getAllByRole('definition')[1]).toHaveTextContent('2')
  })

  it('claims no second copy or verification it has not been told about', async () => {
    freezeClock()
    serve(healthy())
    renderApp('#/backups')
    await screen.findByRole('list', { name: '各应用的备份' })
    expect(screen.queryByText(/副本|校验|演练/)).toBeNull()
  })
})
