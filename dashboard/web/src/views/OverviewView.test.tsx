import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { healthy, NOW, oneWarning, type Scenario } from '../test/fixtures';
import { freezeClock, renderApp, serve } from '../test/harness';
import { itemSummary, opsInbox } from '../test/ops-fixtures';
import { systemOverview } from '../test/overview-fixtures';
import { schedulesView } from '../test/records-fixtures';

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

  it('has the cost, the allowances, the releases, the backups and the schedule beside it, each leading to its page', async () => {
    await showOverview(healthy());
    expect(region('本月模型费用')).toHaveTextContent('$58');
    expect(region('本月模型费用')).toHaveTextContent('Claude $50');
    const allowances = region('Cloudflare 额度');
    await waitFor(() => expect(within(allowances).getAllByRole('listitem')).toHaveLength(4));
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
