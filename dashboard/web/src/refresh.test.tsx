import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { VIEW_INTERVAL_MS } from './api/queries';
import { NOW, healthy } from './test/fixtures';
import { apiError, freezeClock, installFetch, json, renderApp, serve, shellRead, PATHS } from './test/harness';

describe('refresh', () => {
  it('keeps the data age in the top bar and says, relatively, when 刷新 works again (F4)', async () => {
    freezeClock();
    const scenario = healthy();
    // A status was read 2 minutes ago: the next one is due in 8 minutes.
    const calls = serve({
      ...scenario,
      home: {
        ...scenario.home,
        refresh: { ...scenario.home.refresh, next_refresh_at: new Date(NOW.getTime() + 8 * 60_000).toISOString() },
      },
    });
    renderApp();
    await screen.findByRole('region', { name: '整个系统现在怎么转' });
    const button = screen.getByRole('button', { name: '刷新' });
    await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'));
    // Still focusable, with the data age and the wait in its description; no wall-clock time with seconds.
    expect(button).not.toBeDisabled();
    expect(button).toHaveAccessibleDescription(/^数据 ?29分钟前 8 分钟后可再次刷新$/);
    await userEvent.setup().click(button);
    expect(screen.getByText('8 分钟后可再次刷新。')).toHaveAttribute('role', 'status');
    expect(calls.map((call) => call.path)).not.toContain(PATHS.refreshHome);
  });

  it('re-reads the statuses through RefreshHomeView (POST /api/v1/homeView:refresh), then the visible view', async () => {
    freezeClock();
    const base = healthy();
    let refreshed = true;
    let next = NOW.toISOString();
    const calls = serve((call) => ({
      ...base,
      // The page's own GET keeps the button usable; only the declined refresh answers a later window.
      home: {
        ...base.home,
        refresh: {
          ...base.home.refresh,
          refreshed,
          last_refresh_at: NOW.toISOString(),
          next_refresh_at: call.path.endsWith(':refresh') ? next : NOW.toISOString(),
        },
      },
    }));
    renderApp('#/flows');
    const user = userEvent.setup();
    await screen.findByRole('region', { name: '每条流程走到哪一段' });
    const button = screen.getByRole('button', { name: '刷新' });
    // The data age: the last tick (16:30:04 UTC), just under 30 minutes before the fixed clock.
    expect(button).toHaveAccessibleDescription(/^数据 ?29分钟前$/);

    await user.click(button);
    await waitFor(() => expect(screen.getByText('已刷新。')).toHaveAttribute('role', 'status'));
    await waitFor(() => expect(calls.filter((call) => call.path === PATHS.flows)).toHaveLength(2));
    expect(calls.map((call) => call.path)).toContain(PATHS.refreshHome);

    // Declined: the note says when the Worker fetches again (next_refresh_at), not a fixed minute.
    refreshed = false;
    next = new Date(NOW.getTime() + 7 * 60_000 + 10_000).toISOString();
    await user.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(screen.getByText('刚刚刷新过，请在 8 分钟后再试。')).toBeInTheDocument());
  });

  it('re-reads only the visible view every 5 minutes', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    vi.setSystemTime(NOW);
    const calls = serve(healthy());
    renderApp('#/usage');
    await screen.findByRole('region', { name: '明细' });
    // 用量's history is read with its view, on the same interval.
    const history = () => calls.filter((call) => call.path.startsWith(PATHS.usageHistory)).length;
    // The inbox is read once for the 事项 badge; off 事项 it is never polled.
    const inbox = () => calls.filter((call) => call.path === PATHS.inbox).length;
    const views = () =>
      calls
        .filter(
          (call) =>
            call.path !== PATHS.registry && call.path !== PATHS.inbox && !call.path.startsWith(PATHS.usageHistory),
        )
        .map((call) => call.path);
    expect(views()).toEqual([PATHS.cloudflare]);
    await waitFor(() => expect(history()).toBe(1));
    await waitFor(() => expect(inbox()).toBe(1));

    await act(() => vi.advanceTimersByTimeAsync(VIEW_INTERVAL_MS - 1_000));
    expect(views()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    await waitFor(() => expect(views()).toEqual([PATHS.cloudflare, PATHS.cloudflare]));
    await waitFor(() => expect(history()).toBe(2));
    await act(() => vi.advanceTimersByTimeAsync(VIEW_INTERVAL_MS));
    expect(inbox()).toBe(1);
  });

  it('polls the inbox on 事项, and reads a stale one again when the owner comes back to it', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    vi.setSystemTime(NOW);
    const calls = serve(healthy());
    renderApp('#/items');
    const inbox = () => calls.filter((call) => call.path === PATHS.inbox).length;
    await waitFor(() => expect(inbox()).toBe(1));
    await act(() => vi.advanceTimersByTimeAsync(VIEW_INTERVAL_MS + 1_000));
    await waitFor(() => expect(inbox()).toBe(2));
    // Away on 用量 for over a minute: nothing; back on 事项 the stale inbox is read once.
    act(() => {
      window.history.pushState(null, '', '#/usage');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(inbox()).toBe(2);
    act(() => {
      window.history.pushState(null, '', '#/items');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    await waitFor(() => expect(inbox()).toBe(3));
  });

  it('says once on 总览 that a background update failed, of whichever answer', async () => {
    for (const failing of [[PATHS.home], [PATHS.systemOverview], [PATHS.home, PATHS.systemOverview]]) {
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        shouldAdvanceTime: true,
      });
      vi.setSystemTime(NOW);
      serve(healthy());
      const before = globalThis.fetch;
      let fail = false;
      installFetch((call) =>
        fail && failing.some((path) => call.path === path)
          ? apiError(409, 'aborted', '读取失败')
          : before(call.path, call.init),
      );
      const page = renderApp();
      await screen.findByRole('region', { name: '整个系统现在怎么转' });
      await shellRead();
      expect(screen.queryByText(/自动更新失败/)).toBeNull();
      fail = true;
      await act(() => vi.advanceTimersByTimeAsync(VIEW_INTERVAL_MS + 1_000));
      expect(await screen.findAllByText(/自动更新失败：读取失败/)).toHaveLength(1);
      expect(screen.getByRole('region', { name: '整个系统现在怎么转' })).toBeInTheDocument();
      page.unmount();
    }
  });

  it('keeps showing the last data when a background update fails', async () => {
    vi.useFakeTimers({
      toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
      shouldAdvanceTime: true,
    });
    vi.setSystemTime(NOW);
    const scenario = healthy();
    let fail = false;
    installFetch((call) => {
      if (call.path === PATHS.registry) return json(scenario.registry);
      if (fail) throw new TypeError('redirect');
      return json(scenario.home);
    });
    renderApp('#/apps');
    await screen.findByRole('region', { name: '每个应用的两周' });
    fail = true;
    await act(() => vi.advanceTimersByTimeAsync(VIEW_INTERVAL_MS + 1_000));
    const alert = (await screen.findByText(/自动更新失败/)).closest('[role="alert"]');
    expect(alert).toHaveTextContent('自动更新失败：无法连接个人控制台，或登录已过期，请刷新页面。下面显示的是');
    expect(screen.getByRole('region', { name: '每个应用的两周' })).toBeInTheDocument();
  });
});
