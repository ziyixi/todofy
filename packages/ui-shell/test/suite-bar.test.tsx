// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountSuiteBar } from '../src/index.ts';
import { AppSwitcher, SuiteBar } from '../src/react.tsx';

afterEach(() => {
  cleanup();
  document.body.replaceChildren();
});

/** The rows a bar shows: each link's text, address and mark, and whether it has an icon. */
function rows(root: ParentNode) {
  return [...root.querySelectorAll('nav:not(.pc-switcher-menu)')].map((nav) => [
    nav.className,
    nav.getAttribute('aria-label'),
    [...nav.querySelectorAll('a')].map((link) => [
      link.textContent,
      link.getAttribute('href'),
      link.getAttribute('aria-current'),
      link.querySelector('svg')?.innerHTML,
    ]),
  ]);
}

function plain(app: string, route: string, go?: (path: string) => void) {
  let now = route;
  const bar = mountSuiteBar({ app, route: () => now, ...(go === undefined ? {} : { go }) });
  document.body.append(bar.element);
  return {
    ...bar,
    move: (next: string) => {
      now = next;
      bar.paint();
    },
  };
}

const link = (text: string) => {
  const found = [...document.querySelectorAll('a')].find((each) => each.textContent === text);
  if (found === undefined) throw new Error(`no link ${text}`);
  return found;
};

describe('the bar of an app in a suite', () => {
  it('scrolls a row of pages wider than the screen to the page shown', () => {
    const at = (left: number, width: number) => ({ left, width }) as DOMRect;
    const box = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function measured(
      this: Element,
    ) {
      if (this.getAttribute('aria-current') !== 'page' || this.className !== 'pc-subtab') return at(0, 390);
      return this.querySelector('.pc-count') === null ? at(360, 60) : at(165, 84);
    });
    const drawn = render(<SuiteBar app="home" route="/#/items" />);
    const row = drawn.container.querySelector('.pc-subtabs-inner');
    // Its middle (390) moves to the middle of the row (195).
    expect(row?.scrollLeft).toBe(195);
    // The number comes later and makes the link wider: it stays whole.
    const count = { path: '/#/items', many: 3, words: '3 件等你' };
    drawn.rerender(<SuiteBar app="home" route="/#/items" count={count} />);
    expect(row?.scrollLeft).toBe(207);
    box.mockRestore();
  });

  it('shows the suite, its tabs and the current tab’s pages, the same in both forms', () => {
    const bar = plain('todofy', '/events');
    expect(bar.element.querySelector('.pc-switcher-name')?.textContent).toBe('邮件');
    expect(document.title).toBe('事件 · 日报 · 邮件');
    const drawn = render(<SuiteBar app="todofy" route="/events" />);
    expect(rows(drawn.container)).toEqual(rows(bar.element));
    expect(drawn.container.querySelector('.pc-switcher-name')?.textContent).toBe('邮件');
  });

  it('moves the marks without drawing the tabs again, and the pages row only when the tab changes', () => {
    const bar = plain('mail-hero', '/dashboard');
    const [tab, page] = [link('来信'), link('记录')];
    bar.move('/deliveries/9');
    expect(link('记录')).toBe(page);
    expect(page.getAttribute('aria-current')).toBe('page');
    bar.move('/inbox');
    expect(link('来信')).toBe(tab);
    expect(tab.getAttribute('aria-current')).toBe('page');
    expect(bar.element.querySelector<HTMLElement>('.pc-subtabs')?.hidden).toBe(true);
    expect(document.title).toBe('来信 · 邮件');
    bar.unmount();
    expect(document.body.children.length).toBe(0);
  });

  it.each(['plain', 'react'] as const)(
    'follows its own app’s pages itself and leaves the rest to the browser (%s)',
    (form) => {
      const go = vi.fn();
      if (form === 'plain') plain('mailsort', '/overview', go);
      else render(<SuiteBar app="mailsort" route="/overview" go={go} />);
      const click = (text: string, init: MouseEventInit = {}) => fireEvent.click(link(text), { button: 0, ...init });
      // fireEvent answers false when the page took the click over. jsdom follows no link to another address.
      expect(click('设置')).toBe(false);
      expect(click('设置', { metaKey: true })).toBe(true);
      expect(click('来信')).toBe(true);
      expect(go.mock.calls).toEqual([['/labels']]);
    },
  );

  it('puts a number beside the page something waits on and beside the tab that holds it, and none for nothing', () => {
    const count = { path: '/#/items', many: 3, words: '3 件等你' };
    const numbered = (route: string, many = 3) => {
      const { container, unmount } = render(<SuiteBar app="home" route={route} count={{ ...count, many }} />);
      const found = [...container.querySelectorAll('.pc-count')].map((each) => {
        const holder = each.closest('a');
        return [holder?.className, holder?.getAttribute('aria-label'), each.textContent];
      });
      unmount();
      return found;
    };
    const tab = ['pc-tab', '总览，3 件等你', '3'];
    expect(numbered('/#/')).toEqual([tab, ['pc-subtab', '事项，3 件等你', '3']]);
    // Its pages are not shown on another tab: the tab alone says it.
    expect(numbered('/#/usage')).toEqual([tab]);
    expect(numbered('/#/', 0)).toEqual([]);
  });

  it('keeps room for the page’s own actions', () => {
    const drawn = render(
      <SuiteBar app="fleet" route="/#/">
        <button type="button">刷新</button>
      </SuiteBar>,
    );
    expect(drawn.container.querySelector('.pc-appbar-end')?.textContent).toBe('刷新');
    const bar = plain('watch', '/');
    bar.end.append('添加');
    expect(bar.element.querySelector('.pc-appbar-end')?.textContent).toBe('添加');
  });
});

describe('the switcher alone', () => {
  it('mounts for an app outside the suites and leaves with it', () => {
    const drawn = render(<AppSwitcher app="tasks" />);
    expect(drawn.container.querySelector('.pc-switcher-name')?.textContent).toBe('任务');
    drawn.unmount();
    expect(document.querySelector('.pc-switcher')).toBeNull();
  });
});
