import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { BLOCKED_RUN, fixture, serve, show, world } from './test/world.tsx';

const RUNS = '/api/v1/runs';
const ID = BLOCKED_RUN.replace('runs/', '');
const records = async (name: string) => within(await screen.findByRole('group', { name }));

describe('运行记录', () => {
  it('reads every run at once, and lists the ones of the chosen time one line each', async () => {
    const requested = serve(world());
    show('#/runs');
    const rows = (await records('每一次运行')).getAllByRole('button');
    expect(rows).toHaveLength(7);
    expect(rows[1]).toHaveTextContent('10月29日 周四');
    expect(rows[1]).toHaveTextContent('29 分 59 秒5 次6.6 万');
    expect(rows[2]).toHaveTextContent('选题超出节点预算');
    expect(rows[0]).toHaveTextContent('手动');
    expect(requested.filter((url) => url.startsWith(RUNS))).toEqual([RUNS]);
  });

  describe.each([
    { year: 2026, range: '10/24 – 10/25', column: /^10\/23 – 10\/29/ },
    { year: 2027, range: '2026/10/24 – 2026/10/25', column: /^2026\/10\/23 – 2026\/10\/29/ },
  ])('reading the October 2026 archive in $year', ({ year, range, column }) => {
    it('reads the selected range from the address', async () => {
      vi.setSystemTime(new Date(year, 9, 29, 12));
      serve(world());
      show('#/runs');
      const ranges = within(await screen.findByRole('group', { name: '时间范围' }));
      expect(ranges.getByRole('button', { name: '30 天' })).toHaveAttribute('aria-pressed', 'true');
      window.location.hash = '#/runs?time=2026-10-24_2026-10-25';
      expect(await ranges.findByRole('button', { name: range })).toHaveAttribute('aria-pressed', 'true');
      expect((await records('每一次运行')).getAllByRole('button')).toHaveLength(2);
      window.location.hash = '#/runs?time=2026-10-01_2026-10-02';
      expect(await screen.findByText('这段时间没有运行。')).toBeVisible();
    });

    it('names the days in a column and opens the selected week', async () => {
      vi.setSystemTime(new Date(year, 9, 29, 12));
      const { runs } = fixture<{ runs: Record<string, unknown>[] }>('runs');
      serve(world({ [RUNS]: { runs: [...runs, { ...runs[1], name: 'runs/first', issue_date: '2026-01-05' }] } }));
      show('#/runs');
      expect(await screen.findByRole('region', { name: '每天的运行用了多久' })).toBeVisible();
      window.location.hash = '#/runs?time=all';
      const all = within(await screen.findByRole('region', { name: '每 7 天的运行一共用了多久' }));
      expect(all.getByText('点一根柱子看那几天；拖下面的窄带换时间')).toBeVisible();
      fireEvent.click(all.getByRole('button', { name: column }));
      expect(window.location.hash).toBe('#/runs?time=2026-10-23_2026-10-29');
      expect(await screen.findByRole('region', { name: '每天的运行用了多久' })).toBeVisible();
    });
  });

  it("opens a run in one window with its steps, and links to the run's page", async () => {
    serve(world());
    show('#/runs?time=7d');
    fireEvent.click((await records('每一次运行')).getAllByRole('button')[2]!);
    const detail = within(await screen.findByRole('dialog', { name: '10月28日 周三，每日' }));
    expect(window.location.hash).toBe(`#/runs?time=7d&open=${ID}`);
    expect(detail.getByText(/用了 7 分 41 秒，调用模型 3 次。/)).toBeVisible();
    expect(detail.getByRole('link', { name: '运行详情' })).toHaveAttribute('href', `#/${BLOCKED_RUN}`);
    expect(detail.queryByRole('link', { name: '读这一期' })).toBeNull();
    fireEvent.click(detail.getByRole('button', { name: '关闭' }));
    expect(window.location.hash).toBe('#/runs?time=7d');
  });

  it('says that a run in the address cannot be read', async () => {
    serve(world());
    show('#/runs?open=gone');
    const detail = within(await screen.findByRole('dialog', { name: '这次运行' }));
    expect(await detail.findByText('这次运行暂时读不到。')).toBeVisible();
  });

  it('shows more of a long record only when asked', async () => {
    const { runs } = fixture<{ runs: Record<string, unknown>[] }>('runs');
    const many = Array.from({ length: 15 }, (_, index) => ({ ...runs[1], name: `runs/many-${index}` }));
    serve(world({ [RUNS]: { runs: many } }));
    show('#/runs');
    expect((await records('每一次运行')).getAllByRole('button')).toHaveLength(10);
    fireEvent.click(screen.getByRole('button', { name: '再看 5 次' }));
    expect((await records('每一次运行')).getAllByRole('button')).toHaveLength(15);
    expect(screen.queryByRole('button', { name: /再看/ })).toBeNull();
  });

  it('shows how the engine and what it calls stand, though the runs cannot be read', async () => {
    serve(world({ [RUNS]: () => new Response('unavailable', { status: 503 }) }));
    show('#/runs');
    expect(await screen.findByText('运行记录暂时读不到，稍后刷新。')).toBeVisible();
    const engine = await records('引擎和它调用的接口');
    const rows = engine.getAllByRole('listitem').map((row) => row.textContent);
    expect(rows[0]).toContain('后台进程');
    expect(rows.find((row) => row?.includes('个人事项'))).toContain('没有调用');
    expect(rows.find((row) => row?.includes('思源笔记'))).toContain('失败 2 次');
  });

  it("keeps the archive's totals apart from what the newest run called", async () => {
    serve(world());
    show('#/runs');
    const groupOf = async (row: string) => {
      const group = (await records('引擎和它调用的接口')).getByText(row).closest('section');
      return within(group!).getByRole('heading').textContent;
    };
    expect(await groupOf('邮件 › 摘要的个人事项')).toBe('外部接口，最近一次运行');
    expect(await groupOf('思源笔记')).toBe('存档，全部');
  });

  it('says that nothing has run yet', async () => {
    serve(world({ [RUNS]: {} }));
    show('#/runs');
    expect(await screen.findByText('还没有运行过。')).toBeVisible();
  });
});
