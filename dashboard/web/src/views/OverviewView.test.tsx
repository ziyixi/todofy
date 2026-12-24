import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AttentionItem } from '../../../worker/src/api-types.ts';
import { analyticsUnavailable, healthy, NOW, oneWarning, type Scenario } from '../test/fixtures';
import { freezeClock, instead, onlyOnce, PATHS, renderApp, serve } from '../test/harness';
import { itemSummary, opsInbox } from '../test/ops-fixtures';
import { levels, systemOverview } from '../test/overview-fixtures';
import { schedulesView } from '../test/records-fixtures';

/** The two weeks with Home's own entry in them and on the map, as the Worker answers them. */
function withHome() {
  const base = systemOverview();
  const stop = base.stops.find((each) => each.id === 'todofy');
  return {
    ...base,
    entries: [...base.entries, { id: 'home', levels: levels(), episodes: [] }],
    stops: [...base.stops, { ...stop!, id: 'home', title: '巡检', entry: 'home', row: 2 }],
  };
}

async function showOverview(scenario: Scenario) {
  freezeClock();
  const calls = serve(scenario);
  renderApp();
  await screen.findByRole('region', { name: '整个系统现在怎么转' });
  return calls;
}

const region = (name: string) => screen.getByRole('region', { name });
const facts = () => document.querySelector('.pc-facts');

describe('总览', () => {
  it('says in one line how the apps stand, when they were last checked, their versions and their backups', async () => {
    await showOverview(healthy());
    await waitFor(() => expect(facts()).toHaveTextContent('应用 3 个，都正常'));
    expect(facts()).toHaveTextContent('上次检查 29分钟前');
    await waitFor(() => expect(facts()).toHaveTextContent('版本 3 / 5 最新'));
    await waitFor(() => expect(facts()).toHaveTextContent(/备份在一天之内 \d+ \/ \d+/));
  });

  it('counts Home itself among the apps: all is well only with it', async () => {
    await showOverview({ ...healthy(), systemOverview: withHome() });
    await waitFor(() => expect(facts()).toHaveTextContent('应用 4 个，都正常'));
    const own = within(region('整个系统现在怎么转')).getByRole('button', { name: /^巡检/ });
    expect(own).toHaveAccessibleName(/正常$/);
    expect(screen.queryByText(/^定时检查从/)).toBeNull();
  });

  it('says first that the checks stopped and since when: every mark under it is as old', async () => {
    const base = healthy();
    const stopped: AttentionItem = {
      name: 'attentionItems/synthetic-1',
      etag: 'a1-0d8f7a9e-1c2b-4d3e-8f4a-000000000001',
      source: 'dashboard',
      code: 'tick_stale',
      severity: 'critical',
      since: '2026-09-28T06:46:00.000Z',
      metrics: { minutes_since: 2054 },
      target: { view: 'ops' },
    };
    const home = {
      ...base.home,
      attention: { ...base.home.attention, level: 'critical' as const, items: [stopped] },
      refresh: { ...base.home.refresh, last_tick_at: '2026-09-28T06:46:00.000Z' },
    };
    await showOverview({ ...base, home, systemOverview: withHome() });
    expect(await screen.findByText('定时检查从9月28日 14:46 起没有运行，下面是那时的数据。')).toBeInTheDocument();
    expect(facts()).toHaveTextContent('应用 4 个，1 个中断');
    const own = within(region('整个系统现在怎么转')).getByRole('button', { name: /^巡检/ });
    expect(own.querySelector('.pc-state')).toHaveAttribute('data-state', 'danger');
  });

  it('draws the system: every stop with its state and its amount, and what every app stands on', async () => {
    await showOverview(healthy());
    const map = within(region('整个系统现在怎么转'));
    await waitFor(() => expect(map.getByRole('button', { name: /^收件 / })).toHaveAccessibleName('收件 37 封，正常'));
    expect(map.getByRole('button', { name: /^短链接 / })).toHaveAccessibleName(/ 5 次，/);
    // A line says what went along it, or that nothing counts it.
    expect(map.getByRole('img', { name: '邮箱 到 收件，经过 37 封' })).toBeInTheDocument();
    const base = within(map.getByRole('list', { name: '每个应用都用到的' }));
    expect(base.getByRole('button')).toHaveTextContent('模型 120 次调用');
    // A week instead of a day.
    await userEvent.setup().click(map.getByRole('button', { name: '7 天' }));
    expect(map.getByRole('button', { name: /^收件 / })).toHaveAccessibleName(/ 222 封，/);
  });

  it("opens an app from the map: today by the half hour, all fourteen days, then the app's own pages", async () => {
    await showOverview(healthy());
    const user = userEvent.setup();
    await user.click(within(region('整个系统现在怎么转')).getByRole('button', { name: /^收件 / }));
    const window_ = await screen.findByRole('dialog', { name: '收件' });
    expect(within(window_).getByRole('heading', { name: '经过多少' })).toBeInTheDocument();
    expect(within(window_).getByRole('link', { name: /^打开/ })).toHaveAttribute(
      'href',
      'https://mail-hero.ziyixi.science/',
    );
    expect(within(window_).getByRole('link', { name: '信号、操作和备份' })).toHaveAttribute('href', '#/apps/mail-hero');
    expect(window_).toHaveTextContent('无法连接');
  });

  it('puts the apps of a group together in the fourteen days, the groups in the owner’s order', async () => {
    await showOverview(healthy());
    const days = region('最近 14 天');
    await waitFor(() => expect(days.querySelectorAll('.pc-chart-group').length).toBeGreaterThan(0));
    const names = [...days.querySelectorAll('.pc-chart-group')].map((node) => node.textContent);
    expect(names).toEqual(['做事', '邮件', '信息', '钱', '平台'].filter((name) => names.includes(name)));
  });

  it('opens a day of an app from the fourteen, and goes back to all of them in the same window', async () => {
    await showOverview(healthy());
    const user = userEvent.setup();
    const days = within(region('最近 14 天'));
    // 9/28 had an hour without an answer; its cell says so.
    const cell = days.getByRole('button', { name: /^邮件 › 收件，?.*9\/28.*中断/ });
    await user.click(cell);
    const window_ = await screen.findByRole('dialog', { name: '邮件 › 收件' });
    expect(within(window_).getByRole('list', { name: '出过的问题' })).toHaveTextContent('无法连接');
    await user.click(within(window_).getByRole('button', { name: '看全部 14 天' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(window_).queryByRole('button', { name: '看全部 14 天' })).toBeNull();
  });

  it('never says that nothing went wrong on a day its own cell calls broken', async () => {
    // 9/27 in Shanghai: 13 hours down, and no item was opened for them; 9/26 was mostly not read.
    const entries = [
      {
        id: 'todofy',
        levels: levels([
          ['2026-09-26T16:00:00.000Z', 'c'.repeat(26)],
          ['2026-09-25T16:00:00.000Z', 'u'.repeat(32)],
        ]),
        episodes: [],
      },
    ];
    await showOverview({ ...healthy(), systemOverview: systemOverview({ entries }) });
    const user = userEvent.setup();
    const days = within(region('最近 14 天'));
    await user.click(days.getByRole('button', { name: /9\/27.*中断约 13 小时$/ }));
    const window_ = await screen.findByRole('dialog', { name: '邮件 › 摘要' });
    expect(window_).toHaveTextContent('9/27 中断约 13 小时，没有留下原因。');
    const strip = within(within(window_).getByRole('group', { name: /最近 14 天，每天一格$/ }));
    await user.click(strip.getByRole('button', { name: /9\/26/ }));
    expect(window_).toHaveTextContent('9/26 读不到约 16 小时。');
    await user.click(strip.getByRole('button', { name: /9\/25/ }));
    expect(window_).toHaveTextContent('9/25 没有出过问题。');
    await user.click(within(window_).getByRole('button', { name: '看全部 14 天' }));
    expect(window_).toHaveTextContent('这 14 天中断约 13 小时，读不到约 16 小时，没有留下原因。');
  });

  it('promises nothing of the allowances it has not read, or read long ago', async () => {
    await showOverview(analyticsUnavailable());
    const allowances = region('Cloudflare 额度');
    await waitFor(() => expect(allowances).toHaveTextContent(/账期还剩 \d+ 天，还没有读到用量/));
    expect(allowances).not.toHaveTextContent('都够用');
    cleanup();

    const base = healthy();
    const usage = { ...base.cloudflare.usage, status: 'stale' as const, fetched_at: '2026-09-29T06:46:00.000Z' };
    await showOverview({ ...base, cloudflare: { ...base.cloudflare, usage } });
    await waitFor(() => expect(region('Cloudflare 额度')).toHaveTextContent('数据过期，读于 昨天 14:46'));
    expect(region('Cloudflare 额度')).not.toHaveTextContent('都够用');
  });

  it('has the cost, the allowances, the releases, the backups and the schedule beside it, each leading to its page', async () => {
    await showOverview(healthy());
    expect(region('本月模型费用')).toHaveTextContent('$58');
    expect(region('本月模型费用')).toHaveTextContent('Claude $50');
    const allowances = region('Cloudflare 额度');
    await waitFor(() => expect(within(allowances).getAllByRole('listitem')).toHaveLength(4));
    expect(allowances).toHaveTextContent(/账期还剩 \d+ 天，都够用/);
    await waitFor(() => expect(region('发布')).toHaveTextContent('2 次，今天'));
    await waitFor(() => expect(region('备份')).toHaveTextContent(/在一天之内/));
    await waitFor(() => expect(region('定时任务')).toHaveTextContent(/\d+ \/ \d+ 次，今天/));
    for (const [name, link, href] of [
      ['Cloudflare 额度', '用量', '#/usage'],
      ['发布', '发布', '#/releases'],
      ['备份', '备份', '#/backups'],
      ['定时任务', '定时任务', '#/schedules'],
    ] as const)
      expect(within(region(name)).getByRole('link', { name: link })).toHaveAttribute('href', href);
  });

  it('says of the scheduled tasks only what is known', async () => {
    const usual = schedulesView(NOW.valueOf());
    const tasks = usual.registry.tasks.map((task) => ({ ...task, watched_since: null, last_done_at: null, runs: [] }));
    const silent = { ...usual, registry: { ...usual.registry, tasks } };
    await showOverview({ ...healthy(), schedules: silent });
    await waitFor(() => expect(region('定时任务')).toHaveTextContent('还没有任务报到过'));
    expect(within(region('定时任务')).queryByText(/漏/)).toBeNull();
  });

  it('does not take a registry it cannot read for an empty one', async () => {
    await showOverview({ ...healthy(), schedules: null });
    await waitFor(() => expect(region('定时任务')).toHaveTextContent('读不到登记'));
    expect(region('定时任务')).toHaveTextContent('—');
  });

  it('shows trouble as the state of the app it is in, and lists nothing to do', async () => {
    await showOverview({ ...oneWarning(), inbox: opsInbox({ needs_owner: [itemSummary()] }) });
    await waitFor(() => expect(facts()).toHaveTextContent('应用 3 个，1 个有小问题'));
    const digest = within(region('整个系统现在怎么转')).getByRole('button', { name: /^日报/ });
    expect(digest).toHaveAccessibleName(/^日报.*，需关注$/);
    expect(digest.querySelector('.pc-state')).toHaveAttribute('data-state', 'warn');
    expect(screen.queryByRole('region', { name: '需要你处理' })).toBeNull();
    expect(screen.queryByText(/件需要你处理/)).toBeNull();
    expect(document.querySelector('.strip')).toBeNull();
  });

  it('opens an affected application from the facts without scrolling to the map', async () => {
    await showOverview(oneWarning());
    const summary = within(document.querySelector<HTMLElement>('.pc-facts')!);
    const button = await summary.findByRole('button', { name: '邮件 › 摘要' });
    await userEvent.setup().click(button);
    expect(await screen.findByRole('dialog', { name: '邮件 › 摘要' })).toBeInTheDocument();
  });

  it('names at most two affected apps, showing interruptions before smaller problems', async () => {
    const base = healthy();
    const entries = base.home.entries.map((entry) => ({
      ...entry,
      level: entry.id === 'links' ? ('critical' as const) : ('warning' as const),
    }));
    await showOverview({ ...base, home: { ...base.home, entries } });
    await waitFor(() => expect(facts()?.querySelectorAll('button')).toHaveLength(2));
    expect(facts()?.querySelector('button')?.textContent).toBe('短链接');
    expect(facts()).toHaveTextContent('1 个中断，2 个有小问题');
  });

  it('says of the releases that it could not read them, not that there are none', async () => {
    await showOverview({ ...healthy(), releaseHistory: null });
    await waitFor(() => expect(region('发布')).toHaveTextContent('读不到'));
    expect(region('发布')).not.toHaveTextContent('还没有从合并到上线的记录');
  });

  it('says that its two weeks could not be read again, and keeps what it has', async () => {
    freezeClock();
    const base = healthy();
    serve({ ...base, home: { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: NOW.toISOString() } } });
    instead(PATHS.systemOverview, onlyOnce(systemOverview));
    renderApp();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });
    expect(screen.queryByText(/自动更新失败/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是');
    expect(region('整个系统现在怎么转')).toBeInTheDocument();
  });

  it('says so when it cannot be read, and reads it again on request', async () => {
    freezeClock();
    const scenario = healthy();
    let read: Scenario['systemOverview'] = null;
    serve(() => ({ ...scenario, systemOverview: read }));
    renderApp();
    expect(await screen.findByRole('alert')).toHaveTextContent(/^读不到总览：/);
    read = systemOverview();
    await userEvent.setup().click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('region', { name: '整个系统现在怎么转' })).toBeInTheDocument();
  });
});
