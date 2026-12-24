import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RUNNING_REFETCH_MS } from './api.ts';
import { fixture, LATEST_RUN, RECENT_DAYS, serve, show, world } from './test/world.tsx';

const section = async (name: string | RegExp) => within(await screen.findByRole('region', { name }));

describe('今天 (OverviewPage)', () => {
  it('opens with the facts, the steps and one chart in each panel, from two reads', async () => {
    const requested = serve(world());
    show('#/');
    expect((await screen.findByText('最近 14 天')).closest('p')).toHaveTextContent('发出 4 天');
    const steps = within(screen.getByRole('list', { name: '从线索到一期' }));
    await steps.findByRole('button', { name: /选题/ });
    expect(steps.getAllByRole('listitem').map((step) => step.querySelector('b')?.textContent)).toEqual([
      '① 搜集',
      '② 选题',
      '③ 写作',
      '④ 核对',
      '⑤ 发出',
      '⑥ 备份',
    ]);
    expect((await section(/条线索怎么变成/)).getByRole('group', { name: '每个方向的线索走到了哪一步' })).toBeVisible();
    expect((await section('这次运行')).getByRole('group', { name: '10月29日这次运行的每一步' })).toBeVisible();
    expect((await section('最近 14 天的用时')).getByRole('group')).toBeVisible();
    expect(requested).toEqual(['/api/v1/overview', RECENT_DAYS]);
  });

  it('leads the newest issue with its first headline, the others under it with their forms', async () => {
    const overview = fixture<{ latest_edition: Record<string, unknown> }>('overview');
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const topics = Array.from({ length: 9 }, (_, index) => `合成标题 ${index}`);
    const stories = [{ story_id: 'b', title: '合成标题 1', disposition: 'brief' }];
    serve(
      world({
        '/api/v1/overview': { ...overview, latest_edition: { ...overview.latest_edition, topics } },
        [RECENT_DAYS]: { runs: recent.runs.map((run) => (run.name === LATEST_RUN ? { ...run, stories } : run)) },
      }),
    );
    show('#/');
    const paper = await section('最新一期');
    expect(paper.getByText('10月29日 周四 · 9 条')).toBeVisible();
    expect(paper.getByRole('heading', { level: 3, name: '合成标题 0' })).toBeVisible();
    await waitFor(() => {
      expect(paper.getAllByRole('listitem')[0]).toHaveTextContent('合成标题 1简讯');
    });
    expect(paper.getAllByRole('listitem').at(-1)).toHaveTextContent('还有 3 条');
    expect(paper.getByRole('link', { name: '读这一期' })).toHaveAttribute(
      'href',
      '#/issues/00000000-0000-4000-8000-000000000029',
    );
    expect(paper.getByRole('link', { name: '往期' })).toHaveAttribute('href', '#/issues');
  });

  it('opens one window from a step, changes it from inside, and closes it', async () => {
    serve(world());
    show('#/');
    fireEvent.click(await screen.findByRole('button', { name: /② 选题/ }));
    const candidates = await screen.findByRole('dialog', { name: '候选' });
    expect(window.location.hash).toBe('#/?open=candidates');
    fireEvent.click(within(candidates).getByRole('button', { name: /世界/ }));
    const direction = await screen.findByRole('dialog', { name: '世界方向' });
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    fireEvent.click(within(direction).getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(window.location.hash).toBe('#/');
  });

  it('keeps the issue and the facts when the runs behind the charts cannot be read', async () => {
    serve(world({ [RECENT_DAYS]: () => new Response('', { status: 503 }) }));
    show('#/');
    expect(await screen.findAllByText('暂时读不到。')).toHaveLength(3);
    expect((await section('最新一期')).getByRole('link', { name: '读这一期' })).toBeVisible();
    expect(within(screen.getByRole('list', { name: '从线索到一期' })).getAllByText('暂时读不到')).toHaveLength(6);
  });

  it('keeps the charts of the last good read when a later one fails', async () => {
    const answers = world();
    const requested = serve(answers);
    show('#/');
    await screen.findByRole('group', { name: '10月29日这次运行的每一步' });
    delete answers[RECENT_DAYS];
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => {
      expect(requested.filter((url) => url === RECENT_DAYS)).toHaveLength(2);
    });
    expect(screen.getByRole('group', { name: '10月29日这次运行的每一步' })).toBeVisible();
    expect((await section('最近 14 天的用时')).getByRole('group')).toBeVisible();
    expect(screen.queryByText('暂时读不到。')).toBeNull();
  });

  it('reads a running run again, so the charts keep up with it', async () => {
    // Fake timers that still advance on their own, so the page's waits run as usual and the test can jump ahead.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const [newest, ...rest] = recent.runs;
    const requested = serve(world({ [RECENT_DAYS]: { runs: [{ ...newest, state: 'running' }, ...rest] } }));
    show('#/');
    await screen.findByRole('group', { name: '10月29日这次运行的每一步' });
    const reads = () => requested.filter((url) => url === RECENT_DAYS).length;
    expect(reads()).toBe(1);
    await vi.advanceTimersByTimeAsync(RUNNING_REFETCH_MS);
    await waitFor(() => {
      expect(reads()).toBe(2);
    });
  });
});

it('names the flow without a stray space when the run kept no stories', async () => {
  const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
  const [newest, ...rest] = recent.runs;
  serve(world({ [RECENT_DAYS]: { runs: [{ ...newest, stories: [] }, ...rest] } }));
  show('#/');
  expect(await screen.findByRole('region', { name: /^\d+ 条线索怎么变成一期$/ })).toBeVisible();
});

it('describes an unfinished funnel without announcing its final count', async () => {
  const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
  const latest = { ...recent.runs[0], state: 'running', stories: [] };
  serve(
    world({
      [RECENT_DAYS]: { runs: [latest, ...recent.runs.slice(1)] },
      '/api/v1/overview': { ...fixture<Record<string, unknown>>('overview'), latest_run: latest },
    }),
  );
  show('#/');
  expect(await screen.findByRole('region', { name: '线索怎么变成一期' })).toBeVisible();
});
