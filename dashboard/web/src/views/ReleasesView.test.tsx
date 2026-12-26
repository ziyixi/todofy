import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { ReleasesView as ReleasesData, UnitRelease } from '@ziyixi/proto/dashboard/ui/v1/releases_view_wire';
import { healthy } from '../test/fixtures';
import { freezeClock, instead, later, onlyOnce, renderApp, serve, shellRead, PATHS } from '../test/harness';
import { releaseHistory } from '../test/overview-fixtures';
import { MAIN, desiredView, releasesView, sha } from '../test/releases-fixtures';
import { attributionText, compareText, pipeline } from '../lib/releases';

describe('发布', () => {
  it('says how much runs what is asked for, then the newest commit on its way, read-only', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp('#/releases');
    expect(await screen.findByRole('heading', { level: 1, name: '发布' })).toBeInTheDocument();
    await screen.findByRole('region', { name: '谁在什么时候上线' });
    const facts = document.querySelector('.pc-facts');
    expect(facts).toHaveTextContent('版本 3 / 5 最新，1 个正在发布，1 个没发成功');
    expect(facts).toHaveTextContent('今天上线 2 次');
    expect(facts).toHaveTextContent('从合并到上线 通常 26 分钟');
    expect(facts).toHaveTextContent('云资源 和代码不一致');
    expect(facts).toHaveTextContent('开关 1 项和代码不一致');
    const steps = within(screen.getByRole('list', { name: '最新一次提交走到哪了' })).getAllByRole('listitem');
    expect(steps.map((step) => step.textContent)).toEqual([
      expect.stringContaining('合并main 8e438df') as string,
      expect.stringContaining('检查全部通过') as string,
      expect.stringContaining('发布2 / 3 已发布') as string,
      expect.stringContaining('核对云资源和代码不一致') as string,
      expect.stringContaining('记账记下实际在跑的') as string,
    ]);
    // What is behind converges by itself: the page only reads.
    expect(calls.filter((call) => (call.init?.method ?? 'GET') !== 'GET')).toHaveLength(0);
    expect(calls.filter((call) => call.path === PATHS.releases)).toHaveLength(1);
  });

  it('lists every unit with what it runs, and the switches in their own part', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/releases');
    const details = await screen.findByRole('region', { name: '明细' });
    const table = within(details).getByRole('table', { name: '每个应用线上在跑的版本' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('main 8e438df 的发布没有成功');
    expect(rows[0]).toHaveTextContent('卡住');
    expect(rows[1]).toHaveTextContent('Newsletter 引擎与平台');
    expect(rows[1]).toHaveTextContent('新版本 8e438df 正在发布');
    expect(within(table).getByRole('link', { name: '邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
    expect(within(table).getAllByRole('link', { name: '2c71a09' })[0]).toHaveAttribute(
      'href',
      `https://github.com/example-owner/example-repo/commit/${sha(0x2c71a09)}`,
    );

    // The switches, drifted first with the value the file declares; a key shows no value.
    await userEvent.setup().click(within(details).getByRole('button', { name: '开关' }));
    const switches = within(details).getByRole('table', { name: 'Actions 开关和代码的比较' });
    expect(within(switches).getAllByRole('row')[1]).toHaveTextContent('和代码不一致（代码是 false）');
    expect(within(switches).getByText('只记摘要')).toBeInTheDocument();
    expect(within(details).queryByRole('table', { name: '每个应用线上在跑的版本' })).toBeNull();
  });

  it('opens a release: its commit, the units it changed, then one of them, in the same window', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/releases');
    const lanes = await screen.findByRole('group', { name: '每个应用在最近 14 天什么时候上线' });
    const user = userEvent.setup();
    // More than one try is told apart.
    const again = within(lanes).getByRole('button', { name: /第 2 次才成功$/ });
    expect(again).toHaveAccessibleName(/^网页监视，/);
    await user.click(again);
    const commit = await screen.findByRole('dialog', { name: '提交 2c71a09' });
    expect(commit).toHaveTextContent('9月28日 17:00 合并，上线了 1 个应用。');
    expect(within(commit).getByRole('link', { name: '在 GitHub 看这次提交' })).toHaveAttribute(
      'href',
      `https://github.com/example-owner/example-repo/commit/${sha(0x2c71a09)}`,
    );
    const way = within(commit).getByRole('group', { name: '提交 2c71a09 从合并到上线' });
    await user.click(within(way).getByRole('button', { name: /^网页监视/ }));
    const unit = await screen.findByRole('dialog', { name: '网页监视' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(unit).toHaveTextContent('main 8e438df 的发布没有成功');
    expect(within(unit).getByRole('link', { name: '信号、操作和备份' })).toHaveAttribute('href', '#/apps/watch');
    await user.click(within(unit).getByRole('button', { name: '2c71a09' }));
    expect(await screen.findByRole('dialog', { name: '提交 2c71a09' })).toBeInTheDocument();
  });

  it('opens a day from how long its commits took, and says so for a day without any', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/releases');
    const days = await screen.findByRole('group', { name: '每天的提交从合并到第一个应用上线用了多久，取中位' });
    const user = userEvent.setup();
    await user.click(within(days).getByRole('button', { name: /^9\/28/ }));
    const window_ = await screen.findByRole('dialog', { name: '9/28 的上线' });
    expect(within(window_).getByRole('button', { name: /^2c71a09，40 分钟/ })).toBeInTheDocument();
    await user.click(within(window_).getByRole('button', { name: '关闭' }));
    await user.click(within(days).getByRole('button', { name: /^9\/25/ }));
    expect(await screen.findByRole('dialog', { name: '9/25 的上线' })).toHaveTextContent('这一天没有上线。');
  });

  it('keeps the versions when the history cannot be read', async () => {
    freezeClock();
    serve({ ...healthy(), releaseHistory: null });
    renderApp('#/releases');
    expect(await screen.findByText(/^读不到上线的历史：/)).toBeInTheDocument();
    expect(screen.getByRole('table', { name: '每个应用线上在跑的版本' })).toBeInTheDocument();
    expect(document.querySelector('.pc-facts')).toHaveTextContent('今天上线 —');
  });

  it('says why the ledger is behind, and what it shows when the branch is missing', async () => {
    freezeClock();
    serve({
      ...healthy(),
      releases: releasesView({ ledger: { status: 'missing', checked_at: null, repository_url: null }, units: [] }),
    });
    renderApp('#/releases');
    expect(await screen.findByText(/deploy-state 分支还不存在/)).toBeInTheDocument();
    expect(screen.getByText('账本里还没有发布记录。')).toBeInTheDocument();
  });

  it('names a failed read', async () => {
    freezeClock();
    serve({ ...healthy(), releases: null });
    renderApp('#/releases');
    expect(await screen.findByRole('alert')).toHaveTextContent('读不到发布记录：读取失败');
    serve(healthy());
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByRole('list', { name: '最新一次提交走到哪了' })).toBeInTheDocument();
  });

  it('shows that it is reading, never an empty page, and waits for no other view', async () => {
    freezeClock();
    serve(healthy());
    const ledger = later(releasesView);
    instead(PATHS.releases, ledger.handler);
    const reading = renderApp('#/releases');
    await shellRead();
    expect(screen.getByText('正在加载')).toBeInTheDocument();
    ledger.arrive();
    expect(await screen.findByRole('list', { name: '最新一次提交走到哪了' })).toBeInTheDocument();
    reading.unmount();
    serve(healthy());
    const shell = later(() => healthy().home);
    instead(PATHS.home, shell.handler);
    renderApp('#/releases');
    expect(await screen.findByRole('list', { name: '最新一次提交走到哪了' })).toBeInTheDocument();
    shell.arrive();
  });

  it('says in the header when Home last read the ledger, not when the apps were last checked', async () => {
    freezeClock();
    const view = releasesView();
    const ledger = { ...view.ledger, checked_at: '2026-09-29T12:00:00Z' };
    serve({ ...healthy(), releases: { ...view, ledger } });
    renderApp('#/releases');
    await screen.findByRole('list', { name: '最新一次提交走到哪了' });
    expect(screen.getByRole('button', { name: '刷新' })).toHaveAccessibleDescription(/^数据 ?5小时前/);
  });

  it('says that the ledger, or only the history, could not be read again, and keeps what it has', async () => {
    freezeClock();
    const base = healthy();
    const home = { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: base.home.generated_at } };
    for (const [path, first] of [
      [PATHS.releases, releasesView],
      [PATHS.releaseHistory, releaseHistory],
    ] as const) {
      serve({ ...base, home });
      instead(path, onlyOnce(first));
      const page = renderApp('#/releases');
      await screen.findByRole('region', { name: '谁在什么时候上线' });
      expect(screen.queryByText(/自动更新失败/)).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: '刷新' }));
      expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent('下面显示的是 刚刚 的数据。');
      expect(screen.getByRole('region', { name: '谁在什么时候上线' })).toBeInTheDocument();
      page.unmount();
    }
  });
});

describe("发布's words", () => {
  const words = (view: ReleasesData) => pipeline(view).map((step) => `${step.name}:${step.state}:${step.text}`);

  it('walks the newest commit from its merge to the ledger', () => {
    const view = releasesView();
    expect(words(view)).toEqual([
      '合并:ok:main 8e438df',
      '检查:ok:全部通过',
      '发布:danger:2 / 3 已发布',
      '核对:warn:云资源和代码不一致',
      '记账:ok:记下实际在跑的',
    ]);
    expect(pipeline(view)[0]?.href).toBe(`https://github.com/example-owner/example-repo/commit/${MAIN}`);
    const running = releasesView({
      ci_pending: { source: sha(1), started_at: '2026-09-29T16:50:00Z', run_id: '4400' },
    });
    expect(pipeline(running).map((step) => step.state)).toEqual(['ok', 'idle', 'idle', 'idle', 'ok']);
  });

  it('compares a unit with main in one line', () => {
    const view = releasesView();
    const [stuck, converging, same, , skipped] = view.units;
    expect(stuck && compareText(stuck, view.ci)).toBe('main 8e438df 的发布没有成功');
    expect(converging && compareText(converging, view.ci)).toBe('新版本 8e438df 正在发布');
    expect(same && compareText(same, view.ci)).toBe('和 main 一样');
    expect(skipped && compareText(skipped, view.ci)).toBe('main 后来的提交没有改到它');
  });

  it('says what the private lane last did with a unit', () => {
    const view = desiredView();
    const unit: UnitRelease = { ...view.units[0]!, kind: 'private', state: 'in_sync', unverified: null, source: MAIN };
    expect(compareText({ ...unit, desired: MAIN, defer_reason: 'hold' }, null)).toBe('手动冻结');
    expect(attributionText({ ...unit, last_action: 'held', last_reason: 'hold' })).toBeNull();
    const busy = { ...unit, desired: MAIN, defer_reason: 'busy', last_action: 'deferred', last_reason: 'busy' };
    expect(compareText(busy, null)).toBe('等待忙时结束');
    expect(attributionText(busy)).toBeNull();
    expect(attributionText({ ...unit, last_action: 'released', last_reason: 'first' })).toBe('首次收敛');
    // One the lane left alone runs an older commit than the lane released, and names no commit asked of it.
    const { desired: _, ...unchanged } = { ...unit, source: sha(0x2c71a09) };
    expect(compareText(unchanged, view.ci)).toBe('main 后来的提交没有改到它');
    expect(attributionText({ ...unchanged, last_action: 'unchanged', last_reason: 'unchanged' })).toBe('无变化');
  });

  it('compares a unit with the desired state Deploy releases toward', () => {
    const view = desiredView();
    const text = Object.fromEntries(view.units.map((unit) => [unit.unit, compareText(unit, view.ci)]));
    expect(text).toEqual({
      watch: '新版本 8e438df 核验失败',
      platform: '新版本 8e438df 正在发布',
      links: '期望 8e438df，Deploy 正在发布',
      'mail-hero': '和期望一样',
      private: '和 main 一样',
      tasks: '和期望一样',
    });
    expect(words(view)).toEqual([
      '合并:ok:main 8e438df',
      '检查:ok:全部通过',
      '发布:danger:2 / 5 到位',
      '核对:warn:云资源和代码不一致',
      '记账:ok:记下实际在跑的',
    ]);
    const release = (converged: number, controller = true) =>
      words(desiredView({ units: [], desired: { controller, source: MAIN, run_id: '4100', converged, units: 5 } }))[2];
    expect(release(5)).toBe('发布:ok:5 / 5 到位');
    expect(release(4)).toBe('发布:idle:4 / 5 到位，正在发布');
    expect(release(4, false)).toBe('发布:idle:4 / 5 到位，发布关着');
  });

  it('renders unblinded private units with deferred badges, attribution, and private workflows', async () => {
    freezeClock();
    const base = desiredView();
    const view = desiredView({
      units: [
        ...base.units.filter((row) => row.unit !== 'private'),
        {
          unit: 'demo-alpha',
          kind: 'private',
          state: 'in_sync',
          since: null,
          source: sha(0x2c71a09),
          desired: MAIN,
          verified_at: '2026-09-29T10:00:00Z',
          run_id: '4100',
          deploy_job: null,
          unverified: null,
          defer_reason: 'hold',
          last_action: 'held',
          last_reason: 'hold',
          last_duration_seconds: 0,
        },
        {
          unit: 'demo-beta',
          kind: 'private',
          state: 'in_sync',
          since: null,
          source: MAIN,
          desired: MAIN,
          verified_at: '2026-09-29T16:10:00Z',
          run_id: '4101',
          deploy_job: null,
          unverified: null,
          last_action: 'released',
          last_reason: 'changed',
          last_duration_seconds: 42,
        },
      ],
      private_workflows: [
        {
          workflow: 'private_demo_cleanup',
          state: 'ok',
          conclusion: 'success',
          finished_at: '2026-09-29T12:00:00Z',
          overdue_hours: 216,
        },
      ],
    });
    serve({ ...healthy(), releases: view });
    renderApp('#/releases');
    expect(await screen.findByText('暂缓')).toBeInTheDocument();
    expect(document.querySelector('.pc-facts')).toHaveTextContent('1 个暂缓');
    expect(screen.getByText(/手动冻结（期望 8e438df）/)).toBeInTheDocument();
    expect(screen.getByText(/耗时 42s · 闭包变更/)).toBeInTheDocument();
    // Its commit is one of the private repository: a link into this one would lead nowhere.
    const beta = screen.getByText(/耗时 42s · 闭包变更/).closest('tr')!;
    expect(within(beta).getByText('8e438df').closest('a')).toBeNull();
    const details = screen.getByRole('region', { name: '明细' });
    await userEvent.setup().click(within(details).getByRole('button', { name: '私有工作流' }));
    expect(within(details).getByRole('table', { name: '私有仓库定时工作流状态' })).toHaveTextContent(
      'private_demo_cleanup',
    );
  });
});
