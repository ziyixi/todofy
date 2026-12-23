import { act, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SummarizeNodeMetricsRequest_Range as Range } from '@ziyixi/proto/fleet/ui/v1/fleet_ui_service_pb';
import { client } from './api.ts';
import { DAY, MINUTE } from './server.ts';
import { enter, figure, leave, mock, NOW, OLD_STATUS, REPORT, show, STATUS } from './test/page.tsx';

beforeEach(enter);
afterEach(leave);

describe('the server page', () => {
  it('says nothing ran yet instead of drawing an empty page', async () => {
    const { report: _report, receive_time: _time, ...silent } = STATUS;
    mock({ status: { ...silent, freshness: 'never_seen' }, nodes: [] });
    show();
    expect(await screen.findByRole('heading', { name: '服务器还没有上报过' })).toBeVisible();
    expect(screen.queryByRole('list', { name: '服务器各部分' })).toBeNull();
  });
  it('puts the facts, the strip, the load, the memory and four figures on the first screen', async () => {
    mock();
    show();
    const strip = await screen.findByRole('list', { name: '服务器各部分' });
    expect(within(strip).getAllByRole('button')).toHaveLength(6);
    expect(within(strip).getByRole('button', { name: /k3s/ })).toHaveTextContent('3 个服务都在跑');
    expect(screen.getByText('配置').lastElementChild).toHaveTextContent('4 核 16.0 GB');
    expect(figure('最近 24 小时')).toBeVisible();
    expect(figure('内存用在哪')).toHaveTextContent('Newsletter 引擎');
    expect(figure('CPU')).toHaveTextContent('13%');
    expect(figure('内存')).toHaveTextContent('6.00 / 16.0 GB');
    expect(figure('磁盘')).toHaveTextContent('45.0 / 500 GB');
    expect(figure('网络')).toHaveTextContent('现在每秒收 1.50 MB');
    // The page starts at the facts: no heading of its own.
    expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
  });
  it('shows an old report as history: every step unknown, and a line that says so', async () => {
    mock({ status: OLD_STATUS });
    show();
    expect(await screen.findByText(/不代表现在/)).toBeVisible();
    const marks = within(screen.getByRole('list', { name: '服务器各部分' })).getAllByRole('img');
    expect(new Set(marks.map((mark) => mark.dataset['state']))).toEqual(new Set(['unknown']));
  });
  it("falls back to an older observer's two percentages", async () => {
    mock({ nodes: [] });
    show();
    await screen.findByRole('list', { name: '服务器各部分' });
    expect(figure('内存')).toHaveTextContent('30.0%');
    expect(figure('磁盘')).toHaveTextContent('较满的一个，只有百分比');
    expect(figure('CPU')).toHaveTextContent('未知');
  });
  it('asks for seven days of load and runs when that is chosen', async () => {
    const { summarize, list } = mock();
    const user = show();
    await user.click(await screen.findByRole('button', { name: '7 天' }));
    expect(await screen.findByRole('region', { name: '最近 7 天' })).toBeVisible();
    await waitFor(() => expect(summarize).toHaveBeenCalledWith(expect.objectContaining({ range: Range.WEEK })));
    const last = list.mock.lastCall?.[0];
    expect(Number(last?.startTime?.seconds) * 1000).toBe(Date.parse('2026-09-26T00:05:00Z'));
  });
  it('opens a step, then a job inside the same window, and closes back to the page', async () => {
    mock();
    const user = show();
    const strip = await screen.findByRole('list', { name: '服务器各部分' });
    await user.click(within(strip).getByRole('button', { name: /数据备份/ }));
    const dialog = await screen.findByRole('dialog', { name: '备份和恢复演练' });
    const list = within(dialog).getByRole('list', { name: '上次跑得怎么样' });
    await user.click(within(list).getByRole('button', { name: 'Newsletter 引擎 · 备份' }));
    expect(await screen.findByRole('dialog', { name: 'Newsletter 引擎 · 备份' })).toBeVisible();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(window.location.hash).toBe('#/job/newsletter-backup');
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/');
  });
  it('keeps the page when the metrics cannot be read, and says which part is missing', async () => {
    mock();
    vi.spyOn(client, 'summarizeNodeMetrics').mockRejectedValue(new Error('denied'));
    show();
    expect(await screen.findByText(/负载曲线暂时读不到/)).toBeVisible();
    expect(figure('CPU')).toHaveTextContent('13%');
  });
  it('goes from the apps on the map to their windows', async () => {
    mock();
    const user = show();
    const map = await screen.findByRole('region', { name: '服务器里面现在怎么转' });
    await user.click(within(map).getByRole('button', { name: /^Newsletter 引擎/ }));
    expect(await screen.findByRole('dialog', { name: 'Newsletter 引擎' })).toBeVisible();
  });
  it('opens the longer history on its own page', async () => {
    mock();
    show('#/resources');
    expect(await screen.findByRole('region', { name: '各应用的内存' })).toBeVisible();
    expect(screen.queryByRole('list', { name: '服务器各部分' })).toBeNull();
  });
  it('says on the history page, too, that the server fell silent', async () => {
    mock({ status: OLD_STATUS });
    show('#/resources');
    expect(await screen.findByText(/最近一次上报在 4 小时前/)).toBeVisible();
  });
  it('goes on counting while reads fail, and says from when the shown answer is', async () => {
    const { read } = mock();
    show();
    const marks = (): (string | undefined)[] =>
      within(screen.getByRole('list', { name: '服务器各部分' }))
        .getAllByRole('img')
        .map((mark) => mark.dataset['state']);
    await screen.findByRole('list', { name: '服务器各部分' });
    expect(marks()).toContain('ok');
    read.mockRejectedValue(new Error('unreachable'));
    await act(() => vi.advanceTimersByTimeAsync(15 * MINUTE));
    expect(await screen.findByText(/不代表现在/)).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(/下面是 10\/\d \d\d:06 读到的/);
    expect(screen.getByText('最近上报').lastElementChild).toHaveTextContent(/^1\d 分钟前$/);
    expect(new Set(marks())).toEqual(new Set(['unknown']));
    // What it had stays on the page.
    expect(figure('最近 24 小时')).toHaveTextContent('Newsletter 引擎');
  });
  it('opens a moment of the last week again from its address, and shows the way to an older one', async () => {
    mock();
    show(`#/at/${String((NOW - 3 * DAY) / 1000)}`);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('heading', { name: '这时在跑的任务' })).toBeVisible();
    expect(within(dialog).getAllByText('Newsletter 引擎')).toHaveLength(2);
    act(() => {
      window.location.hash = `#/at/${String((NOW - 8 * DAY) / 1000)}`;
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(await screen.findByText(/这个时间不在最近 7 天里/)).toBeVisible();
    expect(screen.getByRole('link', { name: '到“资源”看更早的历史' })).toHaveAttribute('href', '#/resources');
  });
  it('keeps what jobs did before when a report could not read the list of them', async () => {
    const inventory = { state: 'unavailable', workloads: [], jobs: [] };
    mock({ status: { ...STATUS, report: { ...REPORT, workload_inventory: inventory } } });
    show();
    const load = await screen.findByRole('region', { name: '最近 24 小时' });
    await waitFor(() => expect(load).toHaveTextContent('Newsletter 引擎'));
    expect(load).toHaveTextContent('这次上报里没有读到清单');
    expect(load).not.toHaveTextContent('还没有任务的运行记录');
    expect([...load.querySelectorAll('.pc-chart-name')].map((name) => name.textContent)).toContain('备份');
    const strip = within(screen.getByRole('list', { name: '服务器各部分' }));
    expect(strip.getByRole('button', { name: /定时任务/ }).querySelector('.pc-state')).toHaveAttribute(
      'data-state',
      'unknown',
    );
  });
});
