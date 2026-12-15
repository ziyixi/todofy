import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { TabId } from '../router';
import { MORE_TABS, moreSlot, TabBar, TABS } from './TabBar';

const NONE: Record<TabId, number> = { home: 0, items: 0, apps: 0, releases: 0, usage: 0, backups: 0, flows: 0 };

/** The seven tabs (DESIGN 4.10) and the phone's bottom bar of four (首页、事项、应用、更多). */
describe('the tabs', () => {
  it('are 首页、事项、应用、发布、用量、备份、流程, in that order', () => {
    expect(TABS.map((tab) => tab.label)).toEqual(['首页', '事项', '应用', '发布', '用量', '备份', '流程']);
  });

  it('keep 首页、事项、应用 in the phone bar and put 发布、用量、备份、流程 under 更多', () => {
    expect(TABS.filter((tab) => tab.phone === 'bar').map((tab) => tab.label)).toEqual(['首页', '事项', '应用']);
    expect(MORE_TABS.map((tab) => tab.label)).toEqual(['发布', '用量', '备份', '流程']);
    render(<TabBar current="home" badges={NONE} />);
    const nav = screen.getByRole('navigation', { name: '视图' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '#/',
      '#/items',
      '#/apps',
      '#/releases',
      '#/usage',
      '#/backups',
      '#/flows',
    ]);
    // The phone hides exactly the four under 更多 (styles/base.css .tab-secondary; layout.test.ts pins the CSS).
    expect(
      links.filter((link) => link.classList.contains('tab-secondary')).map((link) => link.getAttribute('href')),
    ).toEqual(['#/releases', '#/usage', '#/backups', '#/flows']);
    expect(within(nav).getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page');
  });

  it('opens 更多 as a menu of the other four, closes it on Escape and returns focus', async () => {
    const user = userEvent.setup();
    render(<TabBar current="home" badges={NONE} />);
    const more = screen.getByRole('button', { name: '更多：发布、用量、备份、流程' });
    expect(more).toHaveAttribute('aria-expanded', 'false');
    expect(document.getElementById('tab-menu')).toBeNull();

    // A tap or a click opens it and leaves focus on 更多: no choice looks selected before it is made.
    await user.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const menu = document.getElementById('tab-menu') as HTMLElement;
    expect(
      within(menu)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['#/releases', '#/usage', '#/backups', '#/flows']);
    expect(more).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(document.getElementById('tab-menu')).toBeNull();
    expect(more).toHaveFocus();
  });

  it('moves focus into the menu when the keyboard opens it', async () => {
    const user = userEvent.setup();
    render(<TabBar current="home" badges={NONE} />);
    const more = screen.getByRole('button', { name: '更多：发布、用量、备份、流程' });
    more.focus();
    await user.keyboard('{Enter}');
    const menu = document.getElementById('tab-menu') as HTMLElement;
    expect(within(menu).getByRole('link', { name: '发布' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(more).toHaveFocus();
  });

  it("shows the current view in 更多's slot with only its own count, never another tab's", () => {
    const { rerender } = render(<TabBar current="usage" badges={{ ...NONE, usage: 2, flows: 1, items: 3 }} />);
    let more = screen.getByRole('button', { name: '更多：发布、用量、备份、流程（当前：用量），2 项需关注' });
    expect(more).toHaveClass('tab-current');
    expect(more.querySelector('.tab-badge')).toHaveTextContent('2');
    expect(screen.getByRole('link', { name: '事项，3 项需关注' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '用量，2 项需关注' })).toHaveAttribute('aria-current', 'page');
    // 备份 has nothing: its slot has no badge, though 流程 has one (which its menu entry shows).
    rerender(<TabBar current="backups" badges={{ ...NONE, flows: 1 }} />);
    more = screen.getByRole('button', { name: '更多：发布、用量、备份、流程（当前：备份）' });
    expect(more.querySelector('.tab-badge')).toBeNull();
    expect(more).toHaveTextContent('备份');
    // Elsewhere 更多 carries the four's counts.
    rerender(<TabBar current="home" badges={{ ...NONE, usage: 2, flows: 1 }} />);
    expect(screen.getByRole('button', { name: '更多：发布、用量、备份、流程，3 项需关注' })).not.toHaveClass(
      'tab-current',
    );
  });

  it("puts the current tab's own icon in 更多's slot, the ellipsis only for 更多 itself", () => {
    expect(moreSlot('usage', { ...NONE, flows: 4 })).toEqual({ tab: TABS[4], count: 0 });
    expect(moreSlot('flows', { ...NONE, flows: 4, usage: 1 })).toEqual({ tab: TABS[6], count: 4 });
    expect(moreSlot('items', { ...NONE, flows: 4, usage: 1, items: 2 })).toEqual({ tab: null, count: 5 });
    expect(TABS[4]?.icon).not.toBe(TABS[6]?.icon);
  });

  it('closes the menu when the view changes', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<TabBar current="home" badges={NONE} />);
    await user.click(screen.getByRole('button', { name: /^更多/ }));
    expect(document.getElementById('tab-menu')).not.toBeNull();
    rerender(<TabBar current="backups" badges={NONE} />);
    expect(document.getElementById('tab-menu')).toBeNull();
  });
});
