import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { analyticsUnavailable, healthy } from './test/fixtures';
import { askedItem, itemSummary, opsInbox } from './test/ops-fixtures';
import { apiError, freezeClock, installFetch, json, renderApp, serve, PATHS } from './test/harness';

const views = (paths: string[]) => paths.filter((path) => !path.startsWith(PATHS.registry));

/** What 总览 reads: the combined answer, and the views its small charts and facts come from. */
const OVERVIEW_READS = [
  PATHS.home,
  PATHS.cloudflare,
  PATHS.ops,
  PATHS.systemOverview,
  PATHS.releases,
  PATHS.releaseHistory,
  PATHS.backupStatus,
  PATHS.backupOverview,
  PATHS.schedules,
];

describe('page shell', () => {
  it('starts on 总览 with its pages, the registry, the inbox and only the visible view', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });

    const pages = within(screen.getByRole('navigation', { name: '总览的页面' })).getAllByRole('link');
    expect(
      pages.map((page) => [page.textContent, page.getAttribute('href'), page.getAttribute('aria-current')]),
    ).toEqual([
      ['总览', '/#/', 'page'],
      ['应用', '/#/apps', null],
      ['流程', '/#/flows', null],
      ['请求追踪', '/#/requests', null],
      ['后台任务', '/#/jobs', null],
      ['定时任务', '/#/schedules', null],
      ['事项', '/#/items', null],
    ]);

    await waitFor(() =>
      expect(calls.map((call) => call.path).sort()).toEqual([PATHS.registry, PATHS.inbox, ...OVERVIEW_READS].sort()),
    );
    for (const call of calls)
      expect(call.init).toMatchObject({ credentials: 'same-origin', redirect: 'error', cache: 'no-store' });
    expect(document.title).toBe('总览 · 个人控制台');
    expect(screen.getByText('时区：浏览器本地（Asia/Shanghai）')).toBeInTheDocument();
    expect(screen.getByText('构建 0123456')).toBeInTheDocument();
    expect(screen.getByText('Cloudflare 用量为整个账户')).toBeInTheDocument();
  });

  it('says on every page how many items wait for the owner, on 事项’s link, and nothing when none does', async () => {
    freezeClock();
    const waiting = [askedItem(), askedItem({ name: 'opsItems/M-18' })];
    // Claude is on the first, and Home closes the second by itself: the owner has nothing to do.
    const others = [itemSummary({ name: 'opsItems/M-19' }), askedItem({ name: 'opsItems/M-20', active: false })];
    serve({ ...healthy(), inbox: opsInbox({ items: [...waiting, ...others] }) });
    const page = renderApp('#/usage');
    await screen.findByRole('region', { name: '每项额度用了多少' });
    expect(await screen.findByRole('link', { name: '总览，2 件等你' })).toBeInTheDocument();
    page.unmount();
    const start = renderApp();
    const pages = await screen.findByRole('navigation', { name: '总览的页面' });
    expect(await within(pages).findByRole('link', { name: '事项，2 件等你' })).toHaveAttribute('href', '/#/items');
    start.unmount();
    serve(healthy());
    renderApp();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });
    expect(screen.getByRole('link', { name: '事项' })).toBeInTheDocument();
    expect(document.querySelector('.pc-count')).toBeNull();
  });

  it('switches views by hash, reads each view once and never re-reads the registry', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp();
    const user = userEvent.setup();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });

    await user.click(screen.getByRole('link', { name: '流程' }));
    expect(await screen.findByRole('heading', { level: 1, name: '流程' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '流程' })).toHaveAttribute('aria-current', 'page');
    expect(document.title).toBe('流程 · 总览 · 个人控制台');
    // A tab change moves focus to the new view for keyboard and screen-reader users.
    expect(document.getElementById('main')).toHaveFocus();

    await user.click(screen.getByRole('link', { name: '应用' }));
    expect(await screen.findByRole('heading', { level: 1, name: '应用' })).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: '用量' }));
    expect(await screen.findByRole('region', { name: '每项额度用了多少' })).toBeInTheDocument();
    // 备份 sits under 存储, whose first page is another app's.
    act(() => {
      window.location.hash = '#/backups';
    });
    expect(await screen.findByRole('heading', { level: 1, name: '备份' })).toBeInTheDocument();

    expect(calls.filter((call) => call.path === PATHS.registry)).toHaveLength(1);
    // Each view after 总览 reads its own answers once, 应用 the two weeks its chart shows and 用量 its days of requests
    // (this test's client keeps nothing fresh; the page's keeps a view a minute).
    const paths = views(calls.map((call) => call.path)).filter((path) => path !== PATHS.inbox);
    const count = OVERVIEW_READS.length;
    expect(paths.slice(0, count).sort()).toEqual([...OVERVIEW_READS].sort());
    expect(paths.slice(count).sort()).toEqual(
      [
        PATHS.flows,
        PATHS.home,
        PATHS.systemOverview,
        PATHS.releaseHistory,
        PATHS.cloudflare,
        `${PATHS.usageHistory}?quota=workers_requests&days=28`,
        PATHS.ops,
        PATHS.backupStatus,
        PATHS.backupOverview,
      ].sort(),
    );
    expect(calls.filter((call) => call.path === PATHS.inbox)).toHaveLength(1);
  });

  it('replaces the earlier routes by the new ones in place: 用量 for Cloudflare 监控, 应用 for 操作与记录', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/cloudflare/worker/todofy');
    expect(await screen.findByRole('region', { name: '每项额度用了多少' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/usage/worker/todofy'));
    renderApp('#/ops');
    await waitFor(() => expect(window.location.hash).toBe('#/apps'));
  });

  it('maps the v1 section anchors to their views', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#quota');
    expect(await screen.findByRole('region', { name: '每项额度用了多少' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/usage'));

    renderApp('#canary');
    expect(await screen.findByRole('region', { name: '每条流程走到哪一段' })).toBeInTheDocument();
  });

  it('lists Home’s own reminders under 事项, each leading to where it is shown', async () => {
    freezeClock();
    serve(analyticsUnavailable());
    renderApp('#/items');
    const strip = await screen.findByRole('region', { name: '1 项以后才有影响' });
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
    renderApp('#/apps');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '无法加载页面配置：服务暂时不可用（请求 aaaaaaaaaaaaaaaa）',
    );
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByRole('region', { name: '每个应用的两周' });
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
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载数据：服务暂时不可用（请求 bbbbbbbbbbbbbbbb）');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('region', { name: '每条流程走到哪一段' })).toBeInTheDocument();
  });

  it('keeps the skip link off the router: it focuses main without changing the hash', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/usage');
    await screen.findByRole('region', { name: '每项额度用了多少' });
    await userEvent.click(screen.getByRole('link', { name: '跳到主要内容' }));
    expect(document.getElementById('main')).toHaveFocus();
    expect(window.location.hash).toBe('#/usage');
  });

  it('names Home in its bar with the shared app switcher, which opens every owner app', async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    const switcher = await screen.findByRole('button', { name: '个人控制台，切换应用' });
    await userEvent.setup().click(switcher);
    const apps = screen.getByRole('navigation', { name: '个人云应用' });
    expect(within(apps).getByRole('link', { name: '个人控制台' })).toHaveAttribute('aria-current', 'page');
    expect(within(apps).getByRole('link', { name: '阅读' }).getAttribute('href')).toMatch(/^https:\/\/news\./);
  });

  it('takes the keyboard from the skip link through the app switcher and the tabs to 刷新, then the pages', async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });
    const user = userEvent.setup();
    const order: string[] = [];
    for (let n = 0; n < 16; n++) {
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
      '总览',
      '服务器',
      '模型',
      '存储',
      '用量',
      '发布',
      '刷新',
      '总览',
      '应用',
      '流程',
      '请求追踪',
      '后台任务',
      '定时任务',
      '事项',
    ]);
  });

  it('names every control on 总览, an app page, 备份 and 事项', async () => {
    freezeClock();
    serve(healthy());
    for (const hash of ['', '#/apps/mail-hero', '#/apps/home', '#/backups', '#/items']) {
      const { unmount } = renderApp(hash);
      await screen.findByRole('navigation', { name: '个人控制台' });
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
    await screen.findByRole('region', { name: '整个系统现在怎么转' });
    act(() => {
      window.history.pushState(null, '', '#/flows/site-publish');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByRole('dialog', { name: '网站发布' })).toBeInTheDocument();
  });
});
