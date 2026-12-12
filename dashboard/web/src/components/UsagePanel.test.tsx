import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { chooseOption } from '@ziyixi/ui-kit/testing';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { usageHistory } from '../test/ops-fixtures';
import { dayLabels, plotY, PLOT_HEADROOM, valueLabels } from './UsagePanel';
import { apiError, freezeClock, json, renderApp, serve, type Call } from '../test/harness';

const section = (name: string) => screen.getByRole('region', { name });

async function show(other: (call: Call) => Response = () => json({})): Promise<Call[]> {
  freezeClock();
  const calls = serve({ ...healthy() }, other);
  renderApp('#/usage');
  await screen.findByRole('heading', { name: '耗尽预测' });
  return calls;
}

/** The chart's labels: HTML at the page's own size, placed by percent, never clipped at the plot's edges. */
describe('the daily chart', () => {
  it('starts the first day at the left edge, ends the last at the right, and centres the middle one on its bar', () => {
    const days = Array.from({ length: 31 }, (_, index) => `2026-10-${String(index + 1).padStart(2, '0')}`);
    expect(dayLabels(days)).toEqual([
      { text: '10月1日', at: 0, align: 'start' },
      { text: '10月16日', at: (15.5 / 31) * 100, align: 'middle' },
      { text: '10月31日', at: 100, align: 'end' },
    ]);
    // One or two days: no label twice.
    expect(dayLabels(['2026-10-01'])).toEqual([{ text: '10月1日', at: 0, align: 'start' }]);
    expect(dayLabels(['2026-10-01', '2026-10-02']).map((label) => label.align)).toEqual(['start', 'end']);
    expect(dayLabels([])).toEqual([]);
  });

  it('keeps the top value below the frame, so its label is clear of it, and the axis at the bottom', () => {
    expect(plotY(0, 11_800)).toBe(100);
    expect(plotY(11_800, 11_800)).toBeCloseTo(PLOT_HEADROOM * 100);
    expect(PLOT_HEADROOM * 100).toBeGreaterThanOrEqual(10);
    expect(valueLabels(11_800).map((label) => [label.text, Math.round(label.at)])).toEqual([
      ['0', 100],
      ['5,900', 56],
      ['11,800', 12],
    ]);
    // Large values in the short form, so the gutter stays narrow.
    expect(valueLabels(5_000_000_000).map((label) => label.text)).toEqual(['0', '25亿', '50亿']);
  });

  it('draws the labels as HTML, not as SVG text the viewBox would scale, and keeps each legend key with its word', async () => {
    await show();
    const history = section('每日用量');
    const chart = within(history).getByRole('img');
    expect(chart.querySelector('svg text')).toBeNull();
    expect(chart.querySelector('svg')).toHaveAttribute('preserveAspectRatio', 'none');
    expect([...chart.querySelectorAll('.usage-xtick')].map((tick) => tick.className)).toEqual([
      'usage-xtick usage-xtick-start',
      'usage-xtick usage-xtick-middle',
      'usage-xtick usage-xtick-end',
    ]);
    expect([...chart.querySelectorAll('.usage-ytick')].map((tick) => tick.textContent)).toEqual([
      '0',
      '6,000',
      '12,000',
    ]);
    const legend = within(history).getByRole('list', { name: '图例' });
    expect(
      within(legend)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['当天用量', '偏高', '有窗口', '基线', expect.stringMatching(/^自 .+ 起有记录$/) as string]);
    expect(within(legend).getByText('基线').querySelector('.usage-key-baseline')).not.toBeNull();
  });
});

/** 用量's own parts (components/UsagePanel.tsx): forecasts, the daily history and the windows of expected usage. */
describe('用量', () => {
  it('shows each forecast as a card, Durable Object requests first, with the remainder at the period end and after the window', async () => {
    await show();
    const forecasts = section('耗尽预测');
    const cards = within(forecasts).getAllByRole('listitem');
    expect(cards.map((card) => card.querySelector('.card-title')?.textContent)).toEqual([
      'Durable Objects 请求',
      'Workers 请求',
    ]);
    const first = cards[0] as HTMLElement;
    expect(first).toHaveClass('card-tone-warning');
    expect(first).toHaveTextContent('账期内用完');
    expect(first).toHaveTextContent('约 10.4 天后用完，账期还有 24 天');
    expect(first).toHaveTextContent('每天约 25,000 次（近 7 天）');
    expect(first).toHaveTextContent('10月23日结束时预计超出 340,000 次');
    expect(first).toHaveTextContent('已算进预期窗口还要多用的 40,000 次');
    expect(first).toHaveTextContent(/窗口结束（.+）后预计剩余 165,000 次/);
    expect(first).toHaveTextContent('Home 只上报，不自动停止任何工作');
    expect(cards[1]).toHaveTextContent('够用到账期结束');
    expect(cards[1]).toHaveTextContent('10月23日结束时预计剩余 7,800,000 次');
  });

  it('says why there is no forecast', async () => {
    freezeClock();
    serve({ ...healthy(), usageHistory: usageHistory({ forecasts: [], forecast_at: null, anomalies: [] }) });
    renderApp('#/usage');
    expect(await screen.findByText(/今天还没有算过预测/)).toBeInTheDocument();
  });

  it("draws one line's days with their baselines, says which were high, and lists them newest first", async () => {
    const calls = await show();
    const history = section('每日用量');
    expect(history).toHaveTextContent(
      /昨天（9月28日，UTC）Durable Objects 请求用了 12,000 次，是基线 3,100 次的 3.9 倍/,
    );
    expect(within(history).getByRole('img')).toHaveAccessibleName(
      'Durable Objects 请求，8月30日 至 9月29日，最高 12,000 次，2 天偏高',
    );
    const rows = within(within(history).getByRole('table', { name: '逐日用量' })).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('9月29日（今天到现在）');
    expect(rows[2]).toHaveTextContent('9月28日');
    expect(rows[2]).toHaveTextContent('12,000 次');
    expect(within(rows[2] as HTMLElement).getByText('偏高')).toBeInTheDocument();
    expect(rows[2]).toHaveTextContent('邮件 › 收件 7,200 次、retired-worker 1,200 次');
    expect(rows[9]).toHaveTextContent('偏高（有窗口）');
    // Another line and range read the history again.
    const user = userEvent.setup();
    await chooseOption(user, within(history).getByLabelText('额度'), 'Workers CPU 时间');
    await user.click(within(history).getByRole('button', { name: '90 天' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/v1/usageHistory?quota=workers_cpu_ms&days=90')).toBe(true),
    );
    expect(calls.some((call) => call.path === '/api/v1/usageHistory?quota=do_requests&days=30')).toBe(true);
  });

  it('lists the windows as cards and ends an open one after asking', async () => {
    const ended: Call[] = [];
    await show((call) => {
      if (call.path.endsWith(':end')) {
        ended.push(call);
        return json({ window: { ...usageHistory().windows[0], ends_at: '2026-09-29T17:00:00.000Z', open: false } });
      }
      return apiError(404, 'not_found');
    });
    const windows = section('预期用量窗口');
    const cards = within(windows).getAllByRole('listitem');
    expect(cards[0]).toHaveTextContent('Durable Objects 请求进行中');
    // An expected window is not a problem: an informational mark on a plain card, never a warning.
    expect(cards[0]?.querySelector('.pill')).toHaveClass('pill-info');
    expect(cards[0]?.className).not.toMatch(/card-tone/);
    expect(cards[0]).toHaveTextContent('预计多用 40,000 次 · 你在 Home 上登记');
    expect(cards[1]).toHaveTextContent('全部额度已结束');
    expect(cards[1]).toHaveTextContent('未填预计增量 · 运维 agent 登记');
    expect(within(cards[1] as HTMLElement).queryByRole('button')).toBeNull();
    const user = userEvent.setup();
    await user.click(within(cards[0] as HTMLElement).getByRole('button', { name: '现在结束' }));
    const dialog = await screen.findByRole('dialog', { name: '现在结束这个窗口？' });
    await user.click(within(dialog).getByRole('button', { name: '确认' }));
    expect(await within(windows).findByText('窗口已结束。')).toBeInTheDocument();
    expect(ended[0]?.path).toBe('/api/v1/usageWindows/w-synthetic-open:end');
    expect(JSON.parse(ended[0]?.body ?? '{}')).toEqual({
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
  });

  it("registers the owner's window: a line with its expected extra, or every line without one", async () => {
    const added: Call[] = [];
    await show((call) => {
      if (call.path.endsWith(':addUsageWindow')) {
        added.push(call);
        return added.length === 1
          ? json({ window: usageHistory().windows[0] })
          : apiError(400, 'usage_window_limit', '已有 8 个未结束的用量窗口，请先结束一个');
      }
      return apiError(404, 'not_found');
    });
    const windows = section('预期用量窗口');
    const user = userEvent.setup();
    await user.click(within(windows).getByText('登记窗口'));
    const form = within(windows).getByRole('form', { name: '登记窗口' });
    await user.type(within(form).getByLabelText(/预计多用/), '25000');
    await user.click(within(form).getByRole('button', { name: '登记' }));
    expect(await within(form).findByText('已登记。')).toBeInTheDocument();
    const body = JSON.parse(added[0]?.body ?? '{}') as Record<string, unknown>;
    // The resource name is the path's (`usageHistory:addUsageWindow`), not the body's.
    expect(added[0]?.path).toBe('/api/v1/usageHistory:addUsageWindow');
    expect(body).toMatchObject({ quota: 'do_requests', expected_extra: 25000 });
    expect(Date.parse(String(body.ends_at)) - Date.parse(String(body.starts_at))).toBe(24 * 3_600_000);
    // Every line takes no amount; a refusal reads as its sentence.
    await chooseOption(user, within(form).getByLabelText('额度'), '全部额度');
    expect(within(form).getByLabelText(/预计多用/)).toBeDisabled();
    await user.click(within(form).getByRole('button', { name: '登记' }));
    expect(
      await within(form).findByText('登记失败：已有 8 个未结束的用量窗口，请先结束一个（请求 0123456789abcdef）'),
    ).toBeInTheDocument();
    expect(JSON.parse(added[1]?.body ?? '{}')).not.toHaveProperty('quota');
    expect(JSON.parse(added[1]?.body ?? '{}')).not.toHaveProperty('expected_extra');
    // An end no later than the start is refused before anything is sent: the end's day moved back to the start's.
    await user.click(within(form).getByLabelText('结束日期'));
    await user.keyboard('{ArrowLeft}{Enter}');
    await user.click(within(form).getByRole('button', { name: '登记' }));
    expect(await within(form).findByText('结束时间要晚于开始时间。')).toBeInTheDocument();
    // A time cleared is asked for, not guessed.
    await user.clear(within(form).getByRole('textbox', { name: '结束时间：分' }));
    await user.clear(within(form).getByRole('textbox', { name: '结束时间：时' }));
    await user.click(within(form).getByRole('button', { name: '登记' }));
    expect(await within(form).findByText('开始和结束都要有日期和时间。')).toBeInTheDocument();
    expect(added).toHaveLength(2);
  });
});
