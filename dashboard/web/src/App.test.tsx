import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { analyticsUnavailable, healthy, oneWarning } from './test/fixtures';
import { apiError, freezeClock, installFetch, json, renderApp, serve, PATHS } from './test/harness';

const views = (paths: string[]) => paths.filter((path) => !path.startsWith(PATHS.registry));

describe('page shell', () => {
  it('starts on 首页 with seven tabs, the registry, the inbox and only the visible view', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp();
    await screen.findByRole('link', { name: /^邮件 › 收件：/ });

    const nav = screen.getByRole('navigation', { name: '视图' });
    const tabs = within(nav).getAllByRole('link');
    expect(tabs.map((tab) => tab.getAttribute('href'))).toEqual([
      '#/',
      '#/items',
      '#/apps',
      '#/releases',
      '#/usage',
      '#/backups',
      '#/flows',
    ]);
    expect(tabs.map((tab) => tab.querySelector('.visually-hidden')?.textContent)).toEqual([
      '首页',
      '事项',
      '应用',
      '发布',
      '用量',
      '备份',
      '流程',
    ]);
    expect(within(nav).getByRole('link', { name: '首页' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: '流程' })).not.toHaveAttribute('aria-current');
    // A phone's bottom bar: 首页、事项、应用 and 更多 (components/TabBar.test.tsx).
    expect(within(nav).getByRole('button', { name: '更多：发布、用量、备份、流程' })).toBeInTheDocument();

    await waitFor(() =>
      expect(calls.map((call) => call.path).sort()).toEqual([PATHS.home, PATHS.inbox, PATHS.registry]),
    );
    for (const call of calls)
      expect(call.init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    expect(document.title).toBe('个人控制台');
    expect(screen.getByText('时区：浏览器本地（Asia/Shanghai）')).toBeInTheDocument();
    expect(screen.getByText('构建 0123456')).toBeInTheDocument();
    expect(screen.getByText('Cloudflare 用量为整个账户')).toBeInTheDocument();
  });

  it('switches views by hash, reads each view once and never re-reads the registry', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp();
    const user = userEvent.setup();
    await screen.findByRole('link', { name: /^邮件 › 收件：/ });

    await user.click(screen.getByRole('link', { name: '流程' }));
    expect(await screen.findByRole('heading', { level: 1, name: '流程' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '流程' })).toHaveAttribute('aria-current', 'page');
    expect(document.title).toBe('流程 · 个人控制台');
    // A tab change moves focus to the new view for keyboard and screen-reader users.
    expect(document.getElementById('main')).toHaveFocus();

    await user.click(screen.getByRole('link', { name: '用量' }));
    expect(await screen.findByRole('heading', { name: '账户额度' })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: '应用' }));
    expect(await screen.findByRole('heading', { level: 1, name: '应用' })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: '备份' }));
    expect(await screen.findByRole('heading', { level: 1, name: '备份' })).toBeInTheDocument();

    expect(calls.filter((call) => call.path === PATHS.registry)).toHaveLength(1);
    // 用量 also reads its usage history, once, while it is shown; 备份 Home's own backup and the backup overview. The list
    // of apps reads the home view again (this test's client keeps nothing fresh; the page's keeps a view a minute).
    const paths = views(calls.map((call) => call.path));
    expect(
      paths.filter(
        (path) =>
          path !== PATHS.inbox &&
          path !== PATHS.backupStatus &&
          path !== PATHS.backupOverview &&
          !path.startsWith(PATHS.usageHistory),
      ),
    ).toEqual([PATHS.home, PATHS.flows, PATHS.cloudflare, PATHS.home, PATHS.ops]);
    expect(paths.filter((path) => path.startsWith(PATHS.usageHistory))).toEqual([
      `${PATHS.usageHistory}?quota=do_requests&days=30`,
    ]);
    expect(calls.filter((call) => call.path === PATHS.inbox)).toHaveLength(1);
  });

  it('replaces the earlier routes by the new ones in place: 用量 for Cloudflare 监控, 应用 for 操作与记录', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/cloudflare/worker/todofy');
    expect(await screen.findByRole('heading', { name: '账户额度' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/usage/worker/todofy'));
    renderApp('#/ops');
    await waitFor(() => expect(window.location.hash).toBe('#/apps'));
  });

  it('maps the v1 section anchors to their views', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#quota');
    expect(await screen.findByRole('heading', { name: '账户额度' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/usage'));

    renderApp('#canary');
    expect(await screen.findByRole('article', { name: '邮件 → 任务' })).toBeInTheDocument();
  });

  it('counts attention items on the tab that explains them', async () => {
    freezeClock();
    serve(oneWarning());
    renderApp();
    const nav = await screen.findByRole('navigation', { name: '视图' });
    await waitFor(() => expect(within(nav).getByRole('link', { name: '流程，1 项需关注' })).toBeInTheDocument());
    // On a phone 流程 sits under 更多, which carries its count.
    expect(within(nav).getByRole('button', { name: '更多：发布、用量、备份、流程，1 项需关注' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '首页' })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: '用量' })).toBeInTheDocument();
  });

  it('shows the attention strip on every view, the same items', async () => {
    freezeClock();
    serve(analyticsUnavailable());
    renderApp('#/items');
    const strip = await screen.findByRole('region', { name: '1 项需关注' });
    expect(within(strip).getByRole('link', { name: '查看：个人控制台：用量数据获取失败' })).toHaveAttribute(
      'href',
      '#/usage',
    );
  });

  it('reports a registry failure and retries on request', async () => {
    freezeClock();
    let fail = true;
    const scenario = healthy();
    const calls = installFetch((call) => {
      if (call.path === PATHS.registry) {
        return fail ? apiError(503, 'unavailable', '服务暂时不可用', 'aaaaaaaaaaaaaaaa') : json(scenario.registry);
      }
      return json(scenario.home);
    });
    renderApp();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '无法加载页面配置：服务暂时不可用（请求 aaaaaaaaaaaaaaaa）',
    );
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('link', { name: /^邮件 › 收件：/ });
    expect(calls.filter((call) => call.path === PATHS.registry)).toHaveLength(2);
  });

  it('reports a view failure without hiding the other views', async () => {
    freezeClock();
    const scenario = healthy();
    let fail = true;
    serve(scenario, () => apiError(404, 'not_found'));
    installFetch((call) => {
      if (call.path === PATHS.registry) return json(scenario.registry);
      if (call.path === PATHS.flows)
        return fail ? apiError(503, 'unavailable', '服务暂时不可用', 'bbbbbbbbbbbbbbbb') : json(scenario.flows);
      return json(scenario.home);
    });
    renderApp('#/flows');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '无法加载流程数据：服务暂时不可用（请求 bbbbbbbbbbbbbbbb）',
    );
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('article', { name: '邮件 → 任务' })).toBeInTheDocument();
  });

  it('keeps the skip link off the router: it focuses main without changing the hash', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/usage');
    await screen.findByRole('heading', { name: '账户额度' });
    await userEvent.click(screen.getByRole('link', { name: '跳到主要内容' }));
    expect(document.getElementById('main')).toHaveFocus();
    expect(window.location.hash).toBe('#/usage');
  });

  it('names Home in its bar with the shared app switcher, which lists every owner app', async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    const switcher = await screen.findByRole('button', { name: '个人控制台，切换应用' });
    await userEvent.setup().click(switcher);
    const apps = screen.getByRole('navigation', { name: '个人云应用' });
    expect(within(apps).getByRole('link', { name: '个人控制台' })).toHaveAttribute('aria-current', 'page');
    expect(within(apps).getByRole('link', { name: '网页监视' }).getAttribute('href')).toMatch(/^https:\/\/watch\./);
  });

  it('takes the keyboard from the skip link through the app switcher, the seven tabs and 更多 to 刷新, then into the page', async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    await screen.findByRole('link', { name: /^邮件 › 收件：/ });
    const user = userEvent.setup();
    const order: string[] = [];
    for (let n = 0; n < 11; n++) {
      await user.tab();
      const node = document.activeElement as HTMLElement;
      order.push(
        node.getAttribute('aria-label') ??
          node.querySelector('.visually-hidden')?.textContent ??
          node.textContent ??
          '',
      );
    }
    expect(order).toEqual([
      '跳到主要内容',
      '个人控制台，切换应用',
      '首页',
      '事项',
      '应用',
      '发布',
      '用量',
      '备份',
      '流程',
      '更多：发布、用量、备份、流程',
      '刷新',
    ]);
  });

  it('names every control on 首页, an app page, 备份 and 事项', async () => {
    freezeClock();
    serve(healthy());
    for (const hash of ['', '#/apps/mail-hero', '#/apps/home', '#/backups', '#/items']) {
      const { unmount } = renderApp(hash);
      await screen.findByRole('navigation', { name: '视图' });
      await waitFor(() => expect(screen.queryAllByRole('link').length).toBeGreaterThan(8));
      for (const control of [...screen.queryAllByRole('button'), ...screen.queryAllByRole('link')])
        expect(control, hash).toHaveAccessibleName();
      for (const field of screen.queryAllByRole('combobox')) expect(field, hash).toHaveAccessibleName();
      unmount();
    }
  });

  it('follows hashchange events from outside (digest links, back button)', async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    await screen.findByRole('link', { name: /^邮件 › 收件：/ });
    act(() => {
      window.history.pushState(null, '', '#/flows/site-publish');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    const card = await screen.findByRole('article', { name: '网站发布' });
    expect(within(card).getByRole('button', { name: '收起 网站发布' })).toHaveAttribute('aria-expanded', 'true');
  });
});
