import { KitProvider } from '@ziyixi/ui-kit';
import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App.tsx';
import { DOCS } from './docs/index.ts';
import { COMPONENTS } from './registry.ts';
import { allRoutes, parseRoute, routeHref } from './routes.ts';

function open(hash: string) {
  window.location.hash = hash;
  return render(
    <KitProvider>
      <App />
    </KitProvider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.scheme;
  delete document.documentElement.dataset.pointer;
});

afterEach(() => {
  window.location.hash = '';
});

describe('the pages', () => {
  it('has one page for every registered component and none the registry lacks', () => {
    expect(Object.keys(DOCS).sort()).toEqual(COMPONENTS.map((entry) => entry.id).sort());
    for (const [id, doc] of Object.entries(DOCS)) {
      expect(doc.examples.length, id).toBeGreaterThan(0);
      expect(doc.use.length * doc.avoid.length * doc.access.length, id).toBeGreaterThan(0);
    }
  });

  it('draws every page with one title, and every example of a component live', () => {
    for (const route of allRoutes()) {
      const view = open(routeHref(route));
      expect(screen.getAllByRole('heading', { level: 1 }), routeHref(route)).toHaveLength(1);
      if (route.page === 'component') {
        const doc = DOCS[route.entry.id];
        for (const example of doc?.examples ?? []) {
          expect(screen.getByRole('region', { name: example.title }), example.title).toBeInTheDocument();
        }
        expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(route.entry.name);
      }
      view.unmount();
    }
  });

  it('reads addresses, and says so for an unknown one', () => {
    expect(parseRoute('')).toEqual({ page: 'overview' });
    expect(parseRoute('#/foundations/colors')).toMatchObject({ page: 'foundation', id: 'colors' });
    expect(parseRoute('#/components/select')).toMatchObject({ page: 'component', entry: { id: 'select' } });
    expect(parseRoute('#/components/nothing')).toEqual({ page: 'missing' });
    open('#/components/nothing');
    expect(screen.getByText('找不到这一页')).toBeInTheDocument();
  });
});

describe('the frame', () => {
  it('follows the address and titles the tab', async () => {
    open('#/');
    expect(document.title).toBe('概览 · 组件库');
    await act(async () => {
      window.location.hash = '#/components/menu';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
      await Promise.resolve();
    });
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('菜单');
    expect(document.title).toBe('菜单 · 组件库');
    const nav = screen.getByRole('navigation', { name: '目录' });
    expect(within(nav).getByRole('link', { name: '菜单' })).toHaveAttribute('aria-current', 'page');
  });

  it('filters the sidebar by a name, a React export or a Mac type', async () => {
    const user = userEvent.setup();
    open('#/');
    const nav = screen.getByRole('navigation', { name: '目录' });
    await user.type(within(nav).getByRole('textbox', { name: '搜索组件' }), 'KitSwitch');
    expect(within(nav).getByRole('link', { name: '开关' })).toBeInTheDocument();
    expect(within(nav).queryByRole('link', { name: '按钮' })).toBeNull();
    await user.clear(within(nav).getByRole('textbox', { name: '搜索组件' }));
    await user.type(within(nav).getByRole('textbox', { name: '搜索组件' }), '没有这个');
    expect(within(nav).getByText('没有匹配的页面')).toBeInTheDocument();
  });

  it('switches the whole page to night and touch sizes, and remembers both', async () => {
    const user = userEvent.setup();
    open('#/foundations/modes');
    await user.click(screen.getByRole('button', { name: '显示设置' }));
    await user.click(screen.getByRole('menuitemradio', { name: '夜间' }));
    expect(document.documentElement.dataset.scheme).toBe('night');
    expect(document.documentElement.dataset.colorScheme).toBe('light');
    await user.click(screen.getByRole('button', { name: '显示设置' }));
    await user.click(screen.getByRole('menuitemradio', { name: '触屏' }));
    expect(document.documentElement.dataset.pointer).toBe('touch');
    expect([localStorage.getItem('ui.scheme'), localStorage.getItem('ui.pointer')]).toEqual(['night', 'touch']);
    await user.click(screen.getByRole('button', { name: '显示设置' }));
    await user.click(screen.getByRole('menuitemradio', { name: '跟随系统' }));
    expect(document.documentElement.dataset.scheme).toBeUndefined();
    expect(document.documentElement.dataset.colorScheme).toBe('auto');
  });
});

describe('an example', () => {
  it('shows the HTML the kit drew, and follows the example as it changes', async () => {
    const user = userEvent.setup();
    open('#/components/icon-button');
    const example = screen.getByRole('region', { name: '开关型' });
    await user.click(within(example).getByRole('tab', { name: 'HTML' }));
    const code = within(example).getByRole('region', { name: '开关型的 HTML 代码' });
    expect(code).toHaveTextContent('class="pc-icon-btn"');
    expect(code).toHaveTextContent('aria-pressed="true"');
    await user.click(within(example).getByRole('button', { name: '星标' }));
    expect(await within(example).findByText(/aria-pressed="false"/)).toBeInTheDocument();
    await user.click(within(example).getByRole('tab', { name: 'React' }));
    expect(within(example).getByRole('region', { name: '开关型的 React 代码' })).toHaveTextContent('<IconButton');
  });
});
