import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it } from 'vitest'
import type { TabId } from '../router'
import { MORE_TABS, TabBar, TABS } from './TabBar'

const NONE: Record<TabId, number> = { home: 0, items: 0, apps: 0, usage: 0, backups: 0, flows: 0 }

/** The six tabs (DESIGN 4.10) and the phone's bottom bar of four (首页、事项、应用、更多). */
describe('the tabs', () => {
  it('are 首页、事项、应用、用量、备份、流程, in that order', () => {
    expect(TABS.map((tab) => tab.label)).toEqual(['首页', '事项', '应用', '用量', '备份', '流程'])
  })

  it('keep 首页、事项、应用 in the phone bar and put 用量、备份、流程 under 更多', () => {
    expect(TABS.filter((tab) => tab.phone === 'bar').map((tab) => tab.label)).toEqual(['首页', '事项', '应用'])
    expect(MORE_TABS.map((tab) => tab.label)).toEqual(['用量', '备份', '流程'])
    render(<TabBar current="home" badges={NONE} />)
    const nav = screen.getByRole('navigation', { name: '视图' })
    const links = within(nav).getAllByRole('link')
    expect(links.map((link) => link.getAttribute('href'))).toEqual(['#/', '#/items', '#/apps', '#/usage', '#/backups', '#/flows'])
    // The phone hides exactly the three under 更多 (styles/base.css .tab-secondary; layout.test.ts pins the CSS).
    expect(links.filter((link) => link.classList.contains('tab-secondary')).map((link) => link.getAttribute('href'))).toEqual(['#/usage', '#/backups', '#/flows'])
    expect(within(nav).getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page')
  })

  it('opens 更多 as a menu of the other three, closes it on Escape and returns focus', async () => {
    const user = userEvent.setup()
    render(<TabBar current="home" badges={NONE} />)
    const more = screen.getByRole('button', { name: '更多：用量、备份、流程' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    expect(document.getElementById('tab-menu')).toBeNull()

    await user.click(more)
    expect(more).toHaveAttribute('aria-expanded', 'true')
    const menu = document.getElementById('tab-menu') as HTMLElement
    expect(within(menu).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['#/usage', '#/backups', '#/flows'])
    // Focus moves to the menu's first choice.
    expect(within(menu).getByRole('link', { name: '用量' })).toHaveFocus()

    await user.keyboard('{Escape}')
    expect(document.getElementById('tab-menu')).toBeNull()
    expect(more).toHaveFocus()
  })

  it('names 更多 by the current view when it is one of the three, and carries their badges', () => {
    render(<TabBar current="usage" badges={{ ...NONE, usage: 2, flows: 1, items: 3 }} />)
    const more = screen.getByRole('button', { name: '更多：用量、备份、流程（当前：用量），3 项需关注' })
    expect(more).toHaveClass('tab-current')
    expect(screen.getByRole('link', { name: '事项，3 项需关注' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '用量，2 项需关注' })).toHaveAttribute('aria-current', 'page')
  })

  it('closes the menu when the view changes', async () => {
    const user = userEvent.setup()
    const { rerender } = render(<TabBar current="home" badges={NONE} />)
    await user.click(screen.getByRole('button', { name: /^更多/ }))
    expect(document.getElementById('tab-menu')).not.toBeNull()
    rerender(<TabBar current="backups" badges={NONE} />)
    expect(document.getElementById('tab-menu')).toBeNull()
  })
})
