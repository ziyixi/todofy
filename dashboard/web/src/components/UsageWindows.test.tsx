import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { chooseOption } from '@ziyixi/ui-kit/testing';
import { describe, expect, it } from 'vitest';
import { healthy, type Scenario } from '../test/fixtures';
import { usageHistory } from '../test/ops-fixtures';
import { apiError, freezeClock, json, renderApp, serve, type Call } from '../test/harness';

const section = (name: string) => screen.getByRole('region', { name });

async function show(other: (call: Call) => Response = () => json({}), scenario = healthy()): Promise<Call[]> {
  freezeClock();
  const calls = serve(scenario, other);
  renderApp('#/usage');
  await screen.findByRole('region', { name: '明细' });
  return calls;
}

/** The window of an allowance, opened from its row on the first screen. */
async function openAllowance(name: string): Promise<HTMLElement> {
  const rows = section('每项额度用了多少');
  await userEvent.setup().click(within(rows).getByRole('button', { name: new RegExp(`^${name}，`) }));
  return screen.findByRole('dialog', { name });
}

/** An allowance's days and forecast (components/UsageDetail.tsx). */
describe("an allowance's window", () => {
  it('says how long it lasts at this pace, with what the windows still add', async () => {
    await show();
    const opened = await openAllowance('Durable Objects 请求');
    await within(opened).findByText(/最近 7 天每天约/);
    expect(opened).toHaveTextContent(
      '最近 7 天每天约 25,000 次，约 10.4 天后用完，账期还有 24 天，10月23日结束时会超出 340,000 次。',
    );
    expect(opened).toHaveTextContent('已算进预期窗口还要多用的 40,000 次。');
    expect(opened).toHaveTextContent(/窗口 .+ 结束后约剩 165,000 次。/);
  });

  it('draws its days: the high ones, the ones a window explains, and what one day is made of', async () => {
    await show();
    const opened = await openAllowance('Durable Objects 请求');
    const days = await within(opened).findByRole('group', { name: 'Durable Objects 请求，每天的用量' });
    expect(opened).toHaveTextContent('昨天（9月28日，UTC）用了 12,000 次，是平时的 3.9 倍，没有预期窗口能解释。');
    for (const word of ['当天用量', '偏高', '有预期窗口']) expect(within(opened).getByText(word)).toBeInTheDocument();
    const yesterday = within(days).getByRole('img', { name: /^9\/28，/ });
    expect(yesterday).toHaveAccessibleName('9/28，偏高 12,000 次，平时 3,100 次；最多的是邮件 › 收件、retired-worker');
    expect(within(days).getByRole('img', { name: /^9\/29，/ })).toHaveAccessibleName(/今天到现在/);
  });

  it('reads another stretch when it is asked for, and has no days for what is not kept by day', async () => {
    const calls = await show();
    const opened = await openAllowance('Durable Objects 请求');
    const user = userEvent.setup();
    await user.click(within(opened).getByRole('button', { name: '90 天' }));
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/api/v1/usageHistory?quota=do_requests&days=90')).toBe(true),
    );
    expect(calls.some((call) => call.path === '/api/v1/usageHistory?quota=do_requests&days=28')).toBe(true);
    await user.click(within(opened).getByRole('button', { name: '关闭' }));
    const stored = await openAllowance('R2 存储');
    expect(within(stored).queryByRole('heading', { name: '每天的用量' })).toBeNull();
  });
});

async function showWindows(other?: (call: Call) => Response, scenario?: Scenario): Promise<HTMLElement> {
  await show(other, scenario);
  const parts = within(section('明细')).getByRole('group', { name: '明细' });
  await userEvent.setup().click(within(parts).getByRole('button', { name: '预期窗口' }));
  return section('预期用量窗口');
}

/** 预期窗口 in 明细 (components/UsageWindows.tsx). */
describe('the windows of expected usage', () => {
  it('lists the windows as cards and ends an open one after asking', async () => {
    const ended: Call[] = [];
    const windows = await showWindows((call) => {
      if (call.path.endsWith(':end')) {
        ended.push(call);
        return json({ window: { ...usageHistory().windows[0], ends_at: '2026-09-29T17:00:00.000Z', open: false } });
      }
      return apiError(404, 'not_found');
    });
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
    expect(within(dialog).getByRole('button', { name: '留着' })).toHaveFocus();
    await user.click(within(dialog).getByRole('button', { name: '现在结束' }));
    expect(await within(windows).findByText('窗口已结束。')).toBeInTheDocument();
    expect(ended[0]?.path).toBe('/api/v1/usageWindows/w-synthetic-open:end');
    expect(JSON.parse(ended[0]?.body ?? '{}')).toEqual({
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
  });

  it('deletes a window that has not begun, with buttons that say what they do', async () => {
    const [open] = usageHistory().windows;
    const later = { ...open!, starts_at: '2026-10-02T12:00:00.000Z', ends_at: '2026-10-03T12:00:00.000Z' };
    const ended: Call[] = [];
    const windows = await showWindows(
      (call) => {
        ended.push(call);
        return json({ window: null });
      },
      { ...healthy(), usageHistory: { ...usageHistory(), windows: [later] } },
    );
    const user = userEvent.setup();
    const card = () => within(windows).getByRole('button', { name: '删除' });
    await user.click(card());
    // The button in focus keeps the window: nothing is sent.
    const dialog = await screen.findByRole('dialog', { name: '删除这个窗口？' });
    expect(within(dialog).queryByRole('button', { name: /取消|确认/ })).toBeNull();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(ended).toHaveLength(0);
    await user.click(card());
    const again = await screen.findByRole('dialog', { name: '删除这个窗口？' });
    await user.click(within(again).getByRole('button', { name: '删除' }));
    expect(await within(windows).findByText('已删除这个还没开始的窗口。')).toBeInTheDocument();
    expect(ended).toHaveLength(1);
  });

  it('says how long a window may be before anything is sent, and offers no later day', async () => {
    const added: Call[] = [];
    const windows = await showWindows((call) => {
      added.push(call);
      return json({ window: usageHistory().windows[0] });
    });
    const user = userEvent.setup();
    await user.click(within(windows).getByText('登记窗口'));
    const form = within(windows).getByRole('form', { name: '登记窗口' });
    // It starts on 9/30 at 01:00: 10/14 is the last day offered.
    await user.click(within(form).getByLabelText('结束日期'));
    const days = await screen.findByRole('grid', { name: '结束日期' });
    const day = (date: string) => days.querySelector(`[data-day="${date}"]`) as HTMLElement;
    expect(day('2026-10-15')).toHaveAttribute('aria-disabled', 'true');
    await user.click(day('2026-10-14'));
    const hour = within(form).getByRole('textbox', { name: '结束时间：时' });
    await user.clear(hour);
    await user.type(hour, '02');
    await user.click(within(form).getByRole('button', { name: '登记' }));
    expect(await within(form).findByText('一个窗口最长 14 天。')).toBeInTheDocument();
    expect(added).toHaveLength(0);
  });

  it("registers the owner's window: a line with its expected extra, or every line without one", async () => {
    const added: Call[] = [];
    const windows = await showWindows((call) => {
      if (call.path.endsWith(':addUsageWindow')) {
        added.push(call);
        return added.length === 1
          ? json({ window: usageHistory().windows[0] })
          : apiError(400, 'usage_window_limit', '已有 8 个未结束的用量窗口，请先结束一个');
      }
      return apiError(404, 'not_found');
    });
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
