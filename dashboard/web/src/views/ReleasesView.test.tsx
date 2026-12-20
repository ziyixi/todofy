import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { freezeClock, renderApp, serve, PATHS } from '../test/harness';
import { MAIN, desiredView, releasesView, sha } from '../test/releases-fixtures';
import { changes, compareText, pipeline } from '../lib/releases';

describe('发布', () => {
  it('shows what production runs next to main, the units that need a look first, read-only', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp('#/releases');
    expect(await screen.findByRole('heading', { level: 1, name: '发布' })).toBeInTheDocument();
    const summary = await screen
      .findByRole('list', { name: '发布概况' })
      .catch(() => screen.getByLabelText('发布概况'));
    expect(within(summary).getByText('卡住').nextElementSibling).toHaveTextContent('1');
    expect(within(summary).getByText('收敛中').nextElementSibling).toHaveTextContent('1');
    expect(within(summary).getByText('一致').nextElementSibling).toHaveTextContent('3');
    // Infrastructure drift and one drifted switch.
    expect(within(summary).getByText('漂移').nextElementSibling).toHaveTextContent('2');
    expect(summary).toHaveTextContent('基础设施和代码不一致；开关 1 项不一致');

    const table = screen.getByRole('table', { name: '每个应用线上在跑的版本' });
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows[0]).toHaveTextContent('main 8e438df 的发布没有成功');
    expect(rows[0]).toHaveTextContent('卡住');
    expect(rows[1]).toHaveTextContent('Newsletter 与平台');
    expect(rows[1]).toHaveTextContent('新版本 8e438df 正在发布');
    expect(within(table).getByRole('link', { name: '邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
    expect(within(table).getAllByRole('link', { name: '2c71a09' })[0]).toHaveAttribute(
      'href',
      `https://github.com/example-owner/example-repo/commit/${sha(0x2c71a09)}`,
    );

    // The switches, drifted first with the value the file declares; a key shows no value.
    const switches = screen.getByRole('table', { name: 'Actions 开关和代码的比较' });
    expect(within(switches).getAllByRole('row')[1]).toHaveTextContent('和代码不一致（代码是 false）');
    expect(within(switches).getByText('只记摘要')).toBeInTheDocument();

    // Nothing to press: no button on the page's own content.
    const main = document.getElementById('main') as HTMLElement;
    expect(
      within(main)
        .queryAllByRole('button')
        .filter((button) => button.closest('.view')),
    ).toHaveLength(0);
    await waitFor(() => expect(calls.filter((call) => call.path === PATHS.releases)).toHaveLength(1));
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
    expect(await screen.findByText('读不到发布记录，请稍后重试。')).toBeInTheDocument();
  });
});

describe("发布's words", () => {
  it('walks the newest commit from main to the ledger', () => {
    const view = releasesView();
    expect(pipeline(view).map((step) => `${step.title}:${step.state}:${step.label}`)).toEqual([
      '代码:done:main 8e438df',
      '测试:done:CI 通过',
      '发布:failed:2 / 3 已发布',
      '对账:failed:和代码不一致',
      '记账:done:deploy-state',
    ]);
    const running = releasesView({
      ci_pending: { source: sha(1), started_at: '2026-09-29T16:50:00Z', run_id: '4400' },
    });
    expect(pipeline(running).map((step) => step.state)).toEqual(['done', 'running', 'waiting', 'waiting', 'done']);
  });

  it('compares a unit with main in one line', () => {
    const view = releasesView();
    const [stuck, converging, same, , skipped] = view.units;
    expect(stuck && compareText(stuck, view.ci)).toBe('main 8e438df 的发布没有成功');
    expect(converging && compareText(converging, view.ci)).toBe('新版本 8e438df 正在发布');
    expect(same && compareText(same, view.ci)).toBe('和 main 一样');
    expect(skipped && compareText(skipped, view.ci)).toBe('main 后来的提交没有改到它');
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
    expect(pipeline(view).map((step) => `${step.title}:${step.state}:${step.label}`)).toEqual([
      '代码:done:main 8e438df',
      '测试:done:CI 通过',
      '发布:failed:2 / 5 已收敛',
      '对账:failed:和代码不一致',
      '记账:done:deploy-state',
    ]);
    expect(pipeline(view)[0]?.detail).toBe('期望状态取到 8e438df');
    const calm = desiredView({
      units: [],
      desired: { controller: true, source: MAIN, run_id: '4100', converged: 5, units: 5 },
    });
    expect(pipeline(calm)[2]).toMatchObject({ state: 'done', label: '5 / 5 已收敛' });
    const due = desiredView({
      units: [],
      desired: { controller: true, source: MAIN, run_id: '4100', converged: 4, units: 5 },
    });
    expect(pipeline(due)[2]?.state).toBe('running');
    const off = desiredView({
      units: [],
      desired: { controller: false, source: MAIN, run_id: '4100', converged: 4, units: 5 },
    });
    expect(pipeline(off)[2]).toMatchObject({ state: 'waiting', detail: 'Deploy 控制器关着，只记期望' });
  });

  it("lists the newest changes by time, a run's units together", () => {
    const registry = healthy().registry;
    const listed = changes(registry, releasesView());
    expect(listed[0]?.text).toBe('对账：基础设施和代码不一致');
    expect(listed[1]?.text).toBe(`邮件 › 收件发布到 ${MAIN.slice(0, 7)}`);
    expect(listed.map((change) => change.key)).toContain('manual');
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
          defer_reason: 'quiet_window',
          last_action: 'deferred',
          last_reason: 'quiet_window',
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
    expect((await screen.findAllByText('暂缓')).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/周更静默窗口内暂缓/)).toBeInTheDocument();
    expect(screen.getByText(/耗时 42s · 闭包变更/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '私有工作流' })).toBeInTheDocument();
    expect(screen.getByText('private_demo_cleanup')).toBeInTheDocument();
  });
});
