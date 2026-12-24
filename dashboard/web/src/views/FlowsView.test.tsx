import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { CANARY_DISABLED_NOTE } from '../components/Canary';
import {
  analyticsUnavailable,
  canaryDisabled,
  canaryFailed,
  healthy,
  oneWarning,
  todofyUnreachable,
  withPartialSite,
  type Scenario,
} from '../test/fixtures';
import { freezeClock, renderApp, serve } from '../test/harness';

async function showFlows(scenario: Scenario, hash = '#/flows') {
  freezeClock();
  serve(scenario);
  renderApp(hash);
  await screen.findByRole('heading', { level: 1, name: '流程' });
  return userEvent.setup();
}

/** The map's card of a stage or a flow, by what it says first. */
const stop = (name: RegExp) =>
  within(screen.getByRole('region', { name: '每条流程走到哪一段' })).getByRole('button', { name });
const window_ = (name: string) => screen.getByRole('dialog', { name });
const step = (dialog: HTMLElement, name: RegExp) => within(dialog).getByRole('link', { name });

describe('流程', () => {
  it('draws every flow on one map, by group: its mark, each stage with its own fact and how it stands', async () => {
    await showFlows(healthy());
    expect(document.querySelector('.pc-facts')).toHaveTextContent('流程 5 条，都正常');
    expect(stop(/^网站发布 /)).toHaveAccessibleName('网站发布 正常');
    expect(stop(/^内容同步 /)).toHaveAccessibleName(/，正常$/);
    // A stage outside Home's sight says nothing about itself; a real fact stands under every other (F7).
    expect(stop(/^Notion /)).toHaveAccessibleName('Notion —，未接入');
    // TICK (16:30:04 UTC) in Asia/Shanghai: 00:30 today.
    expect(stop(/^Todofy 个人事项 /)).toHaveAccessibleName('Todofy 个人事项 可达 · 今天 00:30 检查，正常');
    // Newsletter's flow: Todofy's personal items, then the engine.
    const newsletter = healthy().registry.flows.find(({ id }) => id === 'daily-newsletter');
    expect(newsletter?.stages.map(({ name }) => name)).toEqual(['Todofy 个人事项', '采编与投递']);
    // Home creates no daily task in Tasks: there is no 运维摘要 flow.
    expect(screen.queryByText('运维摘要')).toBeNull();
  });

  it('has when each flow last went through, how long the canary took and the busiest stages beside it', async () => {
    await showFlows(healthy());
    const region = (name: string) => screen.getByRole('region', { name });
    expect(region('上次走通是多久以前')).toHaveTextContent('网站发布');
    expect(region('一封测试邮件走完要多久')).toHaveTextContent('走「邮件 → 任务」');
    expect(region('今天哪几段最忙').querySelectorAll('button, [role=button]').length).toBeGreaterThan(0);
  });

  it('says that nobody asked for anything today only once the usage was read today', async () => {
    const idle = (scenario: Scenario): Scenario => ({
      ...scenario,
      flows: {
        ...scenario.flows,
        flows: scenario.flows.flows.map((flow) => ({
          ...flow,
          stages: flow.stages.map((stage) =>
            stage.analytics === null ? stage : { ...stage, analytics: { ...stage.analytics, requests: 0, errors: 0 } },
          ),
        })),
      },
    });
    const busiest = () => screen.getByRole('region', { name: '今天哪几段最忙' });
    await showFlows(idle(healthy()));
    await waitFor(() => expect(busiest()).toHaveTextContent('今天还没有请求。'));
    cleanup();
    await showFlows(idle({ ...healthy(), cloudflare: analyticsUnavailable().cloudflare }));
    expect(busiest()).toHaveTextContent('还没有读到用量。');
    expect(busiest()).not.toHaveTextContent('今天还没有请求');
  });

  it("ends the canary's time when the mail was handled, not when Home's later check saw it", async () => {
    const base = healthy();
    const flows = base.flows.flows.map((flow) =>
      flow.canary == null
        ? flow
        : {
            ...flow,
            canary: {
              ...flow.canary,
              recent: flow.canary.recent.map((run) =>
                run.day === '2026-09-29' ? { ...run, finished_at: '2026-09-29T16:30:04.000Z' } : run,
              ),
            },
          },
    );
    await showFlows({ ...base, flows: { ...base.flows, flows } });
    const panel = screen.getByRole('region', { name: '一封测试邮件走完要多久' });
    expect(within(panel).getByRole('button', { name: /^9月29日/ })).toHaveAccessibleName(/成功 6 分钟/);
  });

  it('marks a flow that sees fewer than half of its stages 部分接入, never 正常', async () => {
    await showFlows(withPartialSite(), '#/flows/site-publish');
    expect(stop(/^网站发布 /)).toHaveAccessibleName('网站发布 部分接入');
    expect(within(window_('网站发布')).getByText('无法判断新鲜度：部分阶段尚未接入')).toBeInTheDocument();
  });

  it("shows a partial flow's real level when it is not ok: 部分接入 only replaces 正常 (F2)", async () => {
    const issue = { stage: 'publish', code: 'unreachable' };
    const base = withPartialSite({ level: 'critical', first_issue: issue });
    const publish = base.flows.flows.find((flow) => flow.id === 'site-publish')!;
    const stages = publish.stages.map((s) =>
      s.id === 'publish' ? { ...s, level: 'critical' as const, reason: 'unreachable' } : s,
    );
    const flows = base.flows.flows.map((flow) => (flow.id === 'site-publish' ? { ...publish, stages } : flow));
    await showFlows({ ...base, flows: { ...base.flows, flows } });
    expect(stop(/^网站发布 /)).toHaveAccessibleName('网站发布 故障');
    expect(stop(/^内容同步 /).querySelector('.pc-state')).toHaveAttribute('data-state', 'danger');
  });

  it('shows a dismissed reminder on the map and in the window without changing the level underneath', async () => {
    const base = oneWarning();
    const item = base.flows.attention.items[0]!;
    const attention = {
      level: 'ok' as const,
      items: [],
      info: [],
      held: [],
      dismissed_items: [{ ...item, dismissed_at: '2026-09-29T16:50:00Z' }],
    };
    base.flows = { ...base.flows, attention };
    await showFlows(base, '#/flows/mail-to-task/consume');
    expect(stop(/^Todofy 摘要 /)).toHaveAccessibleName(/，提醒已关闭$/);
    expect(stop(/^Todofy 摘要 /).querySelector('.pc-state')).toHaveAttribute('data-state', 'idle');
    expect(within(window_('邮件 → 任务')).getByRole('region', { name: /^Todofy 摘要/ })).toHaveTextContent(
      '本批提醒已关闭',
    );
    expect(base.flows.flows.find((flow) => flow.id === 'mail-to-task')?.level).toBe('warning');
  });

  it('opens a stage from the map: its signals, numbers and links, in Chinese only', async () => {
    const user = await showFlows(oneWarning());
    expect(document.querySelector('.pc-facts')).toHaveTextContent('流程 5 条，1 条需关注');
    await user.click(stop(/^Todofy 摘要 24 小时 41 封，需关注$/));
    const dialog = await screen.findByRole('dialog', { name: '邮件 → 任务' });
    expect(window.location.hash).toBe('#/flows/mail-to-task/consume');
    expect(step(dialog, /Todofy 摘要/)).toHaveAttribute('aria-current', 'step');

    const detail = within(dialog).getByRole('region', { name: /^Todofy 摘要/ });
    expect(within(detail).getByText('模型预算超过 80%')).toBeInTheDocument();
    // No raw code beside the label, every metric by its name and unit.
    expect(within(detail).queryByText('gemini_budget_80')).toBeNull();
    expect(within(detail).getByRole('list', { name: '指标' })).toHaveTextContent(/^比例 82.4%$/);
    expect(detail).not.toHaveTextContent(/[a-z]+_[a-z]+/);
    expect(within(detail).getByText(/24 小时 41 封 · 模型调用 43 · 处理中事件 0/)).toBeInTheDocument();
    expect(within(detail).getByRole('link', { name: '在「用量」中查看 todofy、todofy-core →' })).toHaveAttribute(
      'href',
      '#/usage/worker/todofy',
    );
    expect(within(detail).getByRole('link', { name: '打开 邮件 › 摘要（新标签页）' })).toHaveAttribute(
      'target',
      '_blank',
    );
    await user.click(within(dialog).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/flows');
  });

  it('goes from one stage to the next in the same window, and says why an unseen stage is unseen', async () => {
    const user = await showFlows(oneWarning(), '#/flows/mail-to-task/ingest');
    const dialog = window_('邮件 → 任务');
    expect(within(dialog).getByRole('region', { name: /^收件与保存/ })).toBeInTheDocument();
    await user.click(step(dialog, /来源转发/));
    const detail = await within(dialog).findByRole('region', { name: /^来源转发/ });
    expect(within(detail).getByText('来源邮箱的转发在面板之外')).toBeInTheDocument();
    expect(step(dialog, /来源转发/)).toHaveAttribute('aria-current', 'step');
    expect(step(dialog, /收件与保存/)).not.toHaveAttribute('aria-current');
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it("shows a probed stage's last check, whose time never breaks inside", async () => {
    await showFlows(healthy(), '#/flows/site-publish/serve');
    const detail = within(window_('网站发布')).getByRole('region', { name: /^网站可用/ });
    expect(within(detail).getByText(/^探测/).closest('p')).toHaveTextContent(
      '探测 HTTP 200 · 180 ms · 今天 00:30 检查',
    );
    expect(within(detail).getByText('今天 00:30 检查')).toHaveClass('nowrap');
  });

  it("links the Newsletter engine's stage to the console its runs and issues are read in", async () => {
    await showFlows(healthy(), '#/flows/daily-newsletter/fetch');
    const detail = within(window_('每日 Newsletter')).getByRole('region', { name: /^采编与投递/ });
    const link = within(detail).getByRole('link', { name: '打开 每日简报（新标签页）' });
    expect(link).toHaveAttribute('href', 'https://news.ziyixi.science/');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noreferrer noopener');
  });

  it('shows the canary inside the mail flow: 14 days, today and its scope verbatim', async () => {
    await showFlows(oneWarning(), '#/flows/mail-to-task');
    const mail = window_('邮件 → 任务');
    expect(
      within(mail).getByText('最后一次端到端成功：今天 00:06（金丝雀） · 近 14 次运行 13 次成功'),
    ).toBeInTheDocument();
    // Its heading's two parts wrap whole (components/ui.tsx Parts); the name keeps their unseen "·".
    const canary = within(mail).getByRole('region', {
      name: /^金丝雀 ?· ?每天 16:00 UTC（本地 00:00） ?定时$/,
    });
    const list = within(canary).getByRole('list', { name: '近 14 天金丝雀结果（按 UTC 日）' });
    // Real list semantics (F8): 14 listitems, each holding one named cell.
    expect(within(list).getAllByRole('listitem')).toHaveLength(14);
    const days = within(list).getAllByRole('img');
    expect(days).toHaveLength(14);
    for (const day of days) expect(day.closest('li')?.getAttribute('role')).toBeNull();
    expect(days[0]).toHaveAccessibleName('9月16日：成功，用时 6 分钟');
    expect(days[6]).toHaveAccessibleName('9月22日：已跳过（Todofy 处理已暂停，未测试链路）');
    expect(days[13]).toHaveAccessibleName('9月29日（今天，UTC）：成功，用时 6 分钟');
    expect(within(canary).getByText('14 天：13 次成功 · 1 次跳过 · 0 次失败')).toBeInTheDocument();
    expect(
      within(canary).getByText(
        '覆盖范围：由 Mail Hero 直接创建合成邮件，验证投递与 Todofy 处理；不经过来源转发、收件和解析，也不创建任务。',
      ),
    ).toBeInTheDocument();

    const steps = within(within(canary).getByRole('list', { name: '运行阶段' })).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent)).toEqual([
      expect.stringMatching(/^创建完成 · 00:00/),
      expect.stringMatching(/^已排队完成 · 00:00（\+1 秒）/),
      expect.stringMatching(/^已投递完成 · 00:02（\+2 分钟）尝试 1 次，最后 HTTP 204/),
      expect.stringMatching(/^Todofy 完成完成 · 00:06（\+6 分钟）/),
      expect.stringMatching(/^结束完成 · 00:06（\+6 分钟）/),
    ]);
    expect(within(canary).getByText('9月29日（UTC）手动运行')).toHaveTextContent('0 / 3 次');
    expect(within(canary).getByRole('link', { name: '「个人控制台」的应用页' })).toHaveAttribute('href', '#/apps/home');
    expect(within(canary).getByText('最近 14 天，每天最后一次运行')).toBeInTheDocument();
  });

  it('marks a failed canary on its stage and in the day strip', async () => {
    await showFlows(canaryFailed(), '#/flows/mail-to-task');
    const mail = window_('邮件 → 任务');
    expect(stop(/^Webhook 投递 /)).toHaveAccessibleName('Webhook 投递 投递失败 0，故障');
    const days = within(within(mail).getByRole('list', { name: '近 14 天金丝雀结果（按 UTC 日）' })).getAllByRole(
      'img',
    );
    expect(days[13]).toHaveAccessibleName('9月29日（今天，UTC）：失败（HTTP 503）');
    const today = within(mail).getByRole('list', { name: '运行阶段' }).parentElement as HTMLElement;
    expect(within(today).getByText('投递阶段：HTTP 503')).toBeInTheDocument();
  });

  it('explains a switched-off canary', async () => {
    await showFlows(canaryDisabled(), '#/flows/mail-to-task');
    const mail = window_('邮件 → 任务');
    expect(within(mail).getByText(CANARY_DISABLED_NOTE)).toBeInTheDocument();
    expect(within(mail).getByText('下次定时运行')).toHaveTextContent('已关闭');
    expect(within(mail).getByRole('heading', { name: '正在运行' })).toBeInTheDocument();
  });

  it('shows unreachable stages as faults and keeps unclassified codes', async () => {
    const scenario = todofyUnreachable();
    const mail = scenario.flows.flows[0]!;
    scenario.flows = {
      ...scenario.flows,
      flows: [
        { ...mail, unclassified: [{ entry: 'todofy', code: 'brand_new_signal', severity: 'warning' }] },
        ...scenario.flows.flows.slice(1),
      ],
    };
    const user = await showFlows(scenario, '#/flows/mail-to-task');
    const mail_ = window_('邮件 → 任务');
    expect(within(mail_).getByRole('region', { name: '未归类的信号' })).toHaveTextContent(
      '邮件 › 摘要：brand_new_signal',
    );
    await user.click(step(mail_, /Todofy 摘要/));
    const detail = await within(mail_).findByRole('region', { name: /^Todofy 摘要/ });
    expect(within(detail).getByText(/原因：无法连接/)).toBeInTheDocument();
  });
});
