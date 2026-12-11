import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RUNNING_REFETCH_MS } from './api.ts';
import { dayMark } from './Overview.tsx';
import { fixture, LATEST_RUN, serve, show, world } from './test/world.tsx';

const section = async (name: string) => within(await screen.findByRole('region', { name }));

describe('概览', () => {
  it('leads with the latest issue: its title, introduction and the three marks', async () => {
    serve(world());
    show('#/');
    const hero = await section('合成期刊 10/29');
    expect(hero.getByText('最新一期 · 10月29日 周四 · 日常')).toBeVisible();
    expect(hero.getByText('合成导读。')).toBeVisible();
    expect(hero.getByText('运行').nextElementSibling).toHaveTextContent('●已生成');
    expect(hero.getByText('投递').nextElementSibling).toHaveTextContent('●邮件服务已接收');
    expect(hero.getByText('Notion 备份').nextElementSibling).toHaveTextContent('◆同步中');
    expect(hero.getByRole('link', { name: '阅读本期' })).toHaveAttribute(
      'href',
      '#/issues/00000000-0000-4000-8000-000000000029',
    );
    expect(hero.getByRole('link', { name: '查看运行' })).toHaveAttribute(
      'href',
      '#/runs/00000000-0000-4000-8000-000000002900',
    );
  });

  it("shows Fleet's counts and words for the service", async () => {
    serve(world());
    show('#/');
    const service = await section('服务状态');
    expect(service.getByText('后台进程').nextElementSibling).toHaveTextContent('健康');
    expect(service.getByText('发布入口').nextElementSibling).toHaveTextContent('可接收');
    expect(service.getByText('排队').nextElementSibling).toHaveTextContent('0');
    expect(service.getByText('进行中').nextElementSibling).toHaveTextContent('0');
    expect(service.getByText('未确认完成记录').nextElementSibling).toHaveTextContent('2');
    expect(service.getByText(/Notion 备份·创建 1 · Notion 备份·更新 1/)).toBeVisible();
    expect(service.getByText('最近投递记录').closest('li')).toHaveTextContent(
      /^最近投递记录●邮件服务已接收10月29日一期 · 更新于 .+$/,
    );
  });

  it("shows Fleet's latest delivery, the newest settled one, even when it is not the latest issue's", async () => {
    const overview = fixture<{ latest_delivery: Record<string, unknown> }>('overview');
    const latest = {
      ...overview.latest_delivery,
      issue_date: '2026-10-27',
      delivery: { state: 'unknown', update_time: '2026-10-29T15:10:00Z' },
    };
    serve(world({ '/api/v1/overview': { ...overview, latest_delivery: latest } }));
    show('#/');
    const row = (await section('服务状态')).getByText('最近投递记录').closest('li');
    expect(row).toHaveTextContent('10月27日');
    expect(row).toHaveTextContent('◆结果尚未确认');
    cleanup();
    serve(world({ '/api/v1/overview': { ...overview, latest_delivery: undefined } }));
    show('#/');
    expect((await section('服务状态')).getByText('最近投递记录').closest('li')).toHaveTextContent('○尚无投递');
  });

  it('marks each of the 14 days with a shape and a word, oldest first, with a table twin', async () => {
    serve(world());
    show('#/');
    const strip = await section('最近 14 天');
    const days = strip.getAllByRole('listitem').filter((item) => item.closest('ol'));
    expect(days).toHaveLength(14);
    expect(days[0]).toHaveTextContent('16');
    expect(strip.getByRole('link', { name: '10月28日 周三：未发出 · 选题 · 没有可发布内容' })).toHaveAttribute(
      'href',
      '#/runs/00000000-0000-4000-8000-000000002800',
    );
    expect(strip.getByRole('link', { name: '10月29日 周四：已投递' })).toBeVisible();
    expect(strip.getByRole('link', { name: '10月26日 周一：已生成未投递' })).toBeVisible();
    expect(strip.getByRole('img', { name: '10月16日 周五：尚未运行' })).toBeVisible();
    expect(strip.getByRole('table')).toBeInTheDocument();
  });

  it('reads each strip day by its run and delivery', () => {
    expect(dayMark({ issue_date: '2026-10-01' })).toEqual({ label: '尚未运行', tone: 'none' });
    expect(dayMark({ run: 'runs/a', run_state: 'running' })).toEqual({ label: '运行中', tone: 'unknown' });
    expect(dayMark({ run: 'runs/a', run_state: 'ready', delivery_state: 'unknown' })).toEqual({
      label: '结果未确认',
      tone: 'unknown',
    });
    expect(dayMark({ run: 'runs/a', run_state: 'ready', delivery_state: 'rejected' })).toEqual({
      label: '未发出',
      tone: 'bad',
    });
    expect(dayMark({ run: 'runs/a', run_state: 'failed' })).toEqual({ label: '未发出', tone: 'bad' });
  });

  it('counts deliveries, the latest run, model use, feeds and the backup', async () => {
    serve(world());
    show('#/');
    const tiles = within(await screen.findByLabelText('关键数字'));
    expect(tiles.getByText('投递').nextElementSibling).toHaveTextContent('4 / 14');
    expect(tiles.getByText('最近一次运行用时').nextElementSibling).toHaveTextContent('29 分 59 秒');
    expect(tiles.getByText('模型调用 · 7 天').nextElementSibling).toHaveTextContent('19 次');
    expect(tiles.getByText('输入 tokens · 7 天').nextElementSibling).toHaveTextContent('21.8 万');
    expect(tiles.getByText('订阅源 · 最近一次').nextElementSibling).toHaveTextContent('2 / 3 正常');
    expect(tiles.getByText('Notion 待同步').nextElementSibling).toHaveTextContent('7');
  });

  it("draws the flow from the run's frozen graph, with Notion beside it and never a step of it", async () => {
    serve(world());
    show('#/');
    const flow = await section('今日流程');
    const steps = within(await flow.findByRole('list', { name: '流程各步' })).getAllByRole('listitem');
    expect(steps.map((step) => step.querySelector('.step-name')?.textContent)).toEqual([
      '历史',
      '订阅源',
      '搜集',
      '候选',
      '选题',
      '规划',
      '简讯',
      '深读',
      '发布',
      '投递',
    ]);
    for (const step of steps) expect(step).not.toHaveTextContent('Notion');
    expect(steps[1]).toHaveTextContent('部分失败');
    expect(flow.getByText('Notion 备份').closest('.side-note')).toHaveTextContent('发布之后异步复制，不是流程中的一步');
  });

  it("holds a mapped step's longest item, never its whole span, to the budget", async () => {
    // Discovery's directions run one after another, each under its own 240-second budget.
    const ready = fixture<{ nodes: Record<string, unknown>[] }>('run-ready');
    const discovery = async (first: [string, string], second: [string, string]) => {
      const item = (id: string, [start_time, end_time]: [string, string]) => ({
        item_id: id,
        label: id,
        state: 'succeeded',
        start_time,
        end_time,
      });
      const nodes = ready.nodes.map((node) =>
        node.type === 'discovery'
          ? {
              ...node,
              start_time: first[0],
              end_time: second[1],
              items: [item('01-ai-ml', first), item('03-world', second)],
            }
          : node,
      );
      serve(world({ [`/api/v1/${LATEST_RUN}`]: { ...ready, nodes } }));
      show('#/');
      const steps = within(await (await section('今日流程')).findByRole('list', { name: '流程各步' })).getAllByRole(
        'listitem',
      );
      return steps.find((step) => step.querySelector('.step-name')?.textContent === '搜集')?.querySelector('.budget');
    };
    // 420 seconds in all, no item past 240: near the budget, not over it.
    let budget = await discovery(
      ['2026-10-27T14:01:10Z', '2026-10-27T14:04:50Z'],
      ['2026-10-27T14:04:50Z', '2026-10-27T14:08:10Z'],
    );
    expect(budget).toHaveAccessibleName('最长子项用时 220 秒，每项预算 240 秒');
    expect(budget).toHaveClass('near');
    expect(budget).not.toHaveClass('over');
    cleanup();
    budget = await discovery(
      ['2026-10-27T14:01:10Z', '2026-10-27T14:02:10Z'],
      ['2026-10-27T14:02:10Z', '2026-10-27T14:06:20Z'],
    );
    expect(budget).toHaveAccessibleName('最长子项用时 250 秒，每项预算 240 秒');
    expect(budget).toHaveClass('over');
  });

  it('reads a running run again, so the flow keeps up with the attention line', async () => {
    // Fake timers that still advance on their own, so the page's waits run as usual and the test can jump ahead.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const overview = fixture<{ latest_run: Record<string, unknown> }>('overview');
    const running: Record<string, unknown> = { ...fixture('run-ready'), name: LATEST_RUN, state: 'running' };
    delete running.end_time;
    const requested = serve(
      world({
        '/api/v1/overview': { ...overview, latest_run: { ...overview.latest_run, state: 'running' } },
        [`/api/v1/${LATEST_RUN}`]: running,
      }),
    );
    show('#/');
    await (await section('今日流程')).findByRole('list', { name: '流程各步' });
    const reads = () => requested.filter((url) => url.endsWith(LATEST_RUN)).length;
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(RUNNING_REFETCH_MS);
    await waitFor(() => {
      expect(reads()).toBe(2);
    });
  });

  it('lists the external interfaces, the backup as an asynchronous copy', async () => {
    serve(world());
    show('#/');
    const deps = await section('外部接口');
    const rows = deps.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('strong')?.textContent)).toEqual([
      '订阅源 HTTP',
      'Model Router',
      'Todofy 个人事项',
      '邮件服务',
      'Notion 备份',
    ]);
    expect(rows[4]).toHaveTextContent('异步副本，写在记录之后');
    expect(rows[2]).toHaveTextContent('可选，仅你可见');
    // The latest run fetched no personal items: Newsletter's OK over no call is not 正常.
    expect(rows[2]).toHaveTextContent('○没有调用');
    expect(rows[2]).not.toHaveTextContent('正常');
    expect(rows[3]).toHaveTextContent('●正常');
  });

  it("shows the content configuration in Fleet's words", async () => {
    serve(world());
    show('#/');
    const config = await section('内容配置');
    expect(config.getByText('与上次检查目标一致')).toBeVisible();
    expect(config.getByRole('link', { name: '89abcde' })).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('never links a configuration revision that is not http or https', async () => {
    const overview = fixture<{ config: Record<string, unknown> }>('overview');
    serve(
      world({
        '/api/v1/overview': { ...overview, config: { ...overview.config, revision_url: 'javascript:alert(1)' } },
      }),
    );
    show('#/');
    const config = await section('内容配置');
    expect(config.queryByRole('link')).toBeNull();
  });
});
