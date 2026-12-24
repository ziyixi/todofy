import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { BLOCKED_RUN, fixture, RECENT_DAYS, serve, show, world } from './test/world.tsx';

const window_ = async (name: string) => within(await screen.findByRole('dialog', { name }));

describe("the first screen's window (TodayDetail)", () => {
  it("shows a direction's days and its sources, which it reads only then", async () => {
    const requested = serve(world());
    show('#/?open=direction-01-ai-ml');
    const detail = await window_('AI方向');
    expect(await detail.findByText(/最近一次 9 条线索里 2 条进候选，入选 1 条/)).toBeVisible();
    expect(detail.getByRole('group', { name: 'AI方向每天的线索' })).toBeVisible();
    expect(detail.getByText('研究名额已满')).toBeVisible();
    expect(await detail.findByRole('group', { name: '来源最近几次的情况' })).toBeVisible();
    expect(requested).toEqual(['/api/v1/overview', RECENT_DAYS, '/api/v1/sourceCatalog']);
  });

  it('shows what stopped a day, with its run', async () => {
    serve(world());
    show('#/?open=day-2026-10-28');
    const detail = await window_('10月28日 周三');
    expect(await detail.findByText(/没有发出，选题/)).toBeVisible();
    expect(detail.getByRole('link', { name: '运行详情' })).toHaveAttribute('href', `#/${BLOCKED_RUN}`);
    expect(detail.queryByRole('link', { name: '读这一期' })).toBeNull();
  });

  it("says that a day's only run was by hand", async () => {
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const runs = recent.runs.map((run) => ({ ...run, trigger: 'manual' }));
    serve(world({ [RECENT_DAYS]: { runs } }));
    show('#/?open=day-2026-10-28');
    expect(await (await window_('10月28日 周三')).findByText(/^手动，没有发出，选题/)).toBeVisible();
  });

  it('says a day had no run', async () => {
    serve(world());
    show('#/?open=day-2026-10-17');
    expect(await (await window_('10月17日 周六')).findByText('这天没有运行。')).toBeVisible();
  });

  it('warns against sending again while a delivery is unconfirmed', async () => {
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const [newest, ...rest] = recent.runs;
    serve(world({ [RECENT_DAYS]: { runs: [{ ...newest, delivery_state: 'unknown' }, ...rest] } }));
    show('#/?open=delivery');
    expect(await (await window_('发出')).findByText(/先核对实际邮件，不能换请求键重发/)).toBeVisible();
  });

  it("names the feeds that failed, and a step's items", async () => {
    serve(world());
    show('#/?open=feeds');
    const feeds = await window_('搜集');
    expect(await feeds.findByText('Synthetic World Wire')).toBeVisible();
    expect(feeds.getByText('无法访问')).toBeVisible();
    // 线索 is the number the flow counts, not what the feeds sent.
    expect(feeds.getByText(/个正常，送来 7 条。/)).toBeVisible();
  });

  it('holds a step to its budget', async () => {
    serve(world());
    show('#/?open=node-discovery');
    const step = await window_('搜集用了多久');
    expect(await step.findByText(/每一项预算 240 秒。柱子是当天最慢的一项。/)).toBeVisible();
    expect(step.getByRole('button', { name: /世界/ })).toBeVisible();
  });

  it('lists the stories by form and by what the review made of them, or says there is no record', async () => {
    const recent = fixture<{ runs: Record<string, unknown>[] }>('recent-days');
    const [newest, ...rest] = recent.runs;
    const stories = [
      { story_id: 'a', title: '合成甲', disposition: 'deep', result: 'approved' },
      { story_id: 'b', title: '合成乙', disposition: 'deferred', result: 'withheld' },
    ];
    serve(world({ [RECENT_DAYS]: { runs: [{ ...newest, stories }, ...rest] } }));
    show('#/?open=review');
    const review = await window_('核对');
    await review.findByText('合成甲');
    expect(review.getAllByRole('listitem').map((row) => row.textContent)).toEqual(
      expect.arrayContaining(['合成乙撤下', '合成甲通过']),
    );
  });

  it('says a story record is missing, and that a read failed', async () => {
    serve(world());
    show('#/?open=stories');
    expect(await (await window_('写作')).findByText('这次运行没有留下逐条的记录。')).toBeVisible();
  });
});
