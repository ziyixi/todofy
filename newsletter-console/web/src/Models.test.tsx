import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fixture, RECENT_DAYS, serve, show, USAGE, world } from './test/world.tsx';

const datesAsked = (requested: readonly string[]) =>
  requested
    .filter((url) => decodeURIComponent(url).startsWith(USAGE))
    .map((url) => new URL(url, 'https://news.example.test').searchParams)
    .map((query) => [query.get('first_issue_date'), query.get('last_issue_date')]);

describe('模型', () => {
  it('asks for the last 30 days, or the stretch in the address', async () => {
    const requested = serve(world());
    show('#/models');
    expect(await screen.findByText('每天用了多少 tokens')).toBeVisible();
    expect(datesAsked(requested)).toEqual([['2026-09-30', '2026-10-29']]);
    window.location.hash = '#/models?time=2026-10-27_2026-10-27';
    await screen.findByText('10/27');
    expect(datesAsked(requested).at(-1)).toEqual(['2026-10-27', '2026-10-27']);
    const ranges = within(screen.getByRole('group', { name: '时间范围' }));
    fireEvent.click(ranges.getByRole('button', { name: '全部' }));
    expect(window.location.hash).toBe('#/models?time=all');
  });

  it('says so when a long time puts days together in one column', async () => {
    const usage = fixture<{ days: Record<string, unknown>[] }>('model-usage');
    const first = { ...usage.days[0], issue_date: '2026-01-05' };
    serve(world({ [USAGE]: { ...usage, days: [first, ...usage.days] } }));
    show('#/models?time=all');
    const panel = within(await screen.findByRole('region', { name: '每 7 天用了多少 tokens' }));
    expect(panel.getByText('读入加写出，按型号；点一根柱子只看那几天')).toBeVisible();
  });

  it('says what the time comes to, and that the estimate is not a bill', async () => {
    serve(world());
    show('#/models');
    expect(await screen.findByText('16 次，失败 1 次')).toBeVisible();
    expect(screen.getByText('18.2 万 tokens')).toBeVisible();
    expect(screen.getByText('1 次，数字是下限')).toBeVisible();
    expect(screen.getByText(/用订阅的额度时，估算的钱不会真的付/)).toBeVisible();
  });

  it('opens a step in one window: its days, and what each purpose used', async () => {
    const requested = serve(world());
    show('#/models?time=7d');
    const steps = within(await screen.findByRole('group', { name: '每一步用了多少 tokens' }));
    fireEvent.click(steps.getByRole('button', { name: /选题/ }));
    const detail = within(await screen.findByRole('dialog', { name: '选题用的模型' }));
    expect(window.location.hash).toBe('#/models?time=7d&open=selection');
    expect(detail.getByText(/这段时间调用 4 次，6.7 万 tokens，每次限 420 秒。/)).toBeVisible();
    expect(await detail.findByRole('group', { name: '每天用了多久' })).toBeVisible();
    const rows = within(detail.getByRole('group', { name: '按用途' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('没有记用途没有记用时2 次1 次');
    expect(rows[1]).toHaveTextContent('选题一般 58 秒，最慢 58 秒2 次没有');
    expect(requested).toContain(RECENT_DAYS);
  });

  it('opens no window for a step the time does not have', async () => {
    serve(world());
    show('#/models?open=nowhere');
    expect(await screen.findByText('每天用了多少 tokens')).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says 没有调用 for a time without calls, and that the record cannot be read', async () => {
    const empty = { ...fixture('model-usage'), totals: {}, days: [], nodes: [], timed_call_count: 0 };
    serve(world({ [USAGE]: empty }));
    show('#/models');
    expect(await screen.findByText('这段时间没有调用模型。')).toBeVisible();
    expect(screen.getByText('这段时间没有记下用时。')).toBeVisible();
  });

  it('says that the record cannot be read', async () => {
    serve(world({ [USAGE]: () => new Response('unavailable', { status: 503 }) }));
    show('#/models');
    expect(await screen.findByText('模型用量暂时读不到，稍后刷新。')).toBeVisible();
  });
});
