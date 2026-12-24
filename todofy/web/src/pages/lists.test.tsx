import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SUITES } from '@ziyixi/ui-shell';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { routes } from '../routes';
import { EVENT_ID, eventDetail, eventSummary, OTHER_EVENT_ID } from '../test/fixtures';
import { apiError, mockApi, renderApp } from '../test/harness';

/** Another suite app's page in this page's zone (the other repository's name is not written in this source tree). */
const away = (host: string, path: string): unknown =>
  expect.stringMatching(new RegExp(`^https://${host}\\.localhost${path}$`));
const INBOX_HOST = '[a-z]+-[a-z]+';

describe('shell', () => {
  it("lands on 日报 with the 邮件 suite's tabs", async () => {
    mockApi({ 'GET /api/v1/mailEvents': {} });
    const { router } = renderApp('/');
    await screen.findByRole('navigation', { name: '日报的页面' });
    expect(router.state.location.pathname).toBe('/digest');
    // This app's pages are router paths; the suite's other apps open at their own address in this page's zone.
    expect(
      within(screen.getByRole('navigation', { name: '邮件' }))
        .getAllByRole('link')
        .map((tab) => [tab.textContent, tab.getAttribute('href'), tab.getAttribute('aria-current')]),
    ).toEqual([
      ['总览', away('sort', '/overview'), null],
      ['来信', away(INBOX_HOST, '/inbox'), null],
      ['日报', '/digest', 'page'],
      ['投递', away(INBOX_HOST, '/dashboard'), null],
      ['设置', away('sort', '/labels'), null],
    ]);
    const pages = screen.getByRole('navigation', { name: '日报的页面' });
    expect(
      within(pages)
        .getAllByRole('link')
        .map((tab) => [tab.textContent, tab.getAttribute('aria-current')]),
    ).toEqual([
      ['日报', 'page'],
      ['事件', null],
    ]);
  });

  it('puts the app switcher in the shared app bar, its health, budget and settings under 设置, and names the browser tab', () => {
    mockApi({});
    renderApp('/budget');
    expect(screen.getByRole('button', { name: '邮件，切换应用' })).toHaveAttribute('aria-expanded', 'false');
    const pages = within(screen.getByRole('navigation', { name: '设置的页面' }));
    expect(pages.getByRole('link', { name: '模型预算' })).toHaveAttribute('aria-current', 'page');
    expect(pages.getByRole('link', { name: '摘要健康' })).toHaveAttribute('href', '/status');
    expect(pages.getByRole('link', { name: '收件设置' })).toHaveAttribute('href', away(INBOX_HOST, '/settings'));
    expect(document.title).toBe('模型预算 · 设置 · 邮件');
  });

  it('serves every page the 邮件 suite opens on this app', () => {
    const paths = SUITES.flatMap((suite) => suite.tabs.flatMap((tab) => [tab, ...tab.pages]))
      .filter((page) => page.app === 'todofy')
      .map((page) => page.path);
    expect(new Set(paths)).toEqual(new Set(['/events', '/digest', '/status', '/budget', '/setup']));
    const known = routes[0]?.children?.map((route) => `/${route.path ?? ''}`) ?? [];
    for (const path of paths) expect(known, path).toContain(path);
  });
});

describe('events page', () => {
  const EVENTS = 'GET /api/v1/mailEvents';
  const DAYS = {
    'GET /api/v1/mailEvents:summarize': {
      start_time: '2026-08-01T18:00:00Z',
      days: [
        { day: '2026-08-01', complete_count: 5, ignored_count: 1 },
        {
          day: '2026-09-28',
          active_counts: { pending_count: 1, failed_summary_count: 2 },
          complete_count: 40,
          attention_count: 2,
        },
      ],
    },
  };
  const WRITTEN = eventSummary({
    name: `mailEvents/${OTHER_EVENT_ID}`,
    state: 'complete',
    error_code: undefined,
    attempt_count: 0,
    attention: false,
    subject: 'Synthetic invoice',
    brief: '水费 48 元，周四前交。',
    update_time: '2026-09-28T08:00:14Z',
  });
  const FAILED = eventSummary({ subject: 'Synthetic notice' });
  const searches = (calls: { path: string; search: string }[]) =>
    calls.filter(({ path }) => path === '/api/v1/mailEvents').map(({ search }) => decodeURIComponent(search));

  beforeEach(() => {
    vi.stubEnv('TZ', 'America/Los_Angeles');
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-09-28T12:05:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('reads the last thirty days and says which mail each line is, how long it took and what went wrong', async () => {
    const { calls } = mockApi({ ...DAYS, [EVENTS]: { mail_events: [FAILED, WRITTEN] } });
    renderApp('/events');
    expect(await screen.findByRole('button', { name: /Synthetic invoice.*水费 48 元.*已完成.*14 秒/ })).toBeVisible();
    expect(
      screen.getByRole('button', { name: /Synthetic notice.*模型暂时不可用，12 次没写成.*摘要失败/ }),
    ).toBeVisible();
    expect(screen.queryByText(/f8c1e9a0/)).not.toBeInTheDocument();
    expect(await screen.findByText('这段时间')).toHaveTextContent('这段时间 43 封');
    expect(searches(calls)).toEqual([
      '?page_size=100&filter=receive_time >= "2026-08-30T07:00:00.000Z" AND receive_time < "2026-09-29T07:00:00.000Z"',
    ]);
    expect(calls.find(({ path }) => path.endsWith(':summarize'))?.search).toBe('?time_zone=America%2FLos_Angeles');
  });

  it('refreshes a rolling event list after Pacific midnight and leaves the current day stable', async () => {
    const { calls } = mockApi({ ...DAYS, [EVENTS]: {} });
    renderApp('/events');
    await waitFor(() => expect(searches(calls).at(-1)).toContain('receive_time < "2026-09-29T07:00:00.000Z"'));
    vi.setSystemTime(Date.parse('2026-09-28T18:00:00Z'));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(searches(calls)).toHaveLength(1);
    vi.setSystemTime(Date.parse('2026-09-29T16:00:00Z'));
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(searches(calls).at(-1)).toContain('receive_time < "2026-09-30T07:00:00.000Z"'));
  });

  it('offers the states this time has, with how many, and keeps the choice and the time in the address', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      ...DAYS,
      [EVENTS]: (call) =>
        call.search.includes('page_token=')
          ? { mail_events: [FAILED] }
          : { mail_events: [WRITTEN], next_page_token: 'next-1' },
    });
    const { router } = renderApp('/events');
    const choices = within(await screen.findByRole('group', { name: '按状态筛选' }));
    await choices.findByRole('button', { name: '全部 43' });
    expect(choices.getAllByRole('button').map((each) => each.textContent)).toEqual([
      '全部 43',
      '需要关注 2',
      '待摘要 1',
      '已完成 40',
      '摘要失败 2',
    ]);
    await user.click(choices.getByRole('button', { name: '已完成 40' }));
    await user.click(screen.getByRole('button', { name: '全部' }));
    expect(router.state.location.search).toBe('?state=complete&range=all');
    expect(choices.getByRole('button', { name: '已完成 45' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(searches(calls)).toContain('?page_size=100&filter=state = COMPLETE'));
    await user.click(await screen.findByRole('button', { name: '再看 30 封' }));
    expect(await screen.findByRole('button', { name: /Synthetic notice/ })).toBeVisible();
    expect(searches(calls).at(-1)).toBe('?page_size=100&page_token=next-1&filter=state = COMPLETE');
    expect(screen.queryByRole('button', { name: /^再看/ })).not.toBeInTheDocument();
  });

  it('has the hours of a short stretch counted for it, whatever the list is narrowed to', async () => {
    const { calls } = mockApi({
      'GET /api/v1/mailEvents:summarize': (call) =>
        call.search.includes('hours_start_time=')
          ? { hours: [{ start_time: '2026-09-28T09:00:00Z', complete_count: 128, ignored_count: 2 }] }
          : DAYS['GET /api/v1/mailEvents:summarize'],
      [EVENTS]: { mail_events: [WRITTEN], next_page_token: 'next-1' },
    });
    renderApp('/events?state=complete&range=2026-09-28T01_2026-09-28T03');
    expect(await screen.findByText('这段时间')).toHaveTextContent('这段时间 130 封');
    expect(calls.map(({ path, search }) => path.endsWith(':summarize') && decodeURIComponent(search))).toContain(
      '?hours_start_time=2026-09-28T08:00:00Z&hours_end_time=2026-09-28T11:00:00Z',
    );
  });

  it('leads the old 关注 address to what needs a look, of all the time', async () => {
    const { calls } = mockApi({ ...DAYS, [EVENTS]: {} });
    const { router } = renderApp('/attention');
    expect(await screen.findByText(/没有需要关注的信/)).toBeVisible();
    expect(router.state.location.pathname + router.state.location.search).toBe('/events?state=attention&range=all');
    expect(searches(calls)).toEqual(['?page_size=100&filter=attention = true']);
  });

  it('opens a line in a window: how it went, its summary, and the way to its own page', async () => {
    const user = userEvent.setup();
    mockApi({
      ...DAYS,
      [EVENTS]: { mail_events: [FAILED] },
      [`GET /api/v1/mailEvents/${EVENT_ID}`]: eventDetail({
        transitions: [
          { transition_time: '2026-09-28T08:00:00Z', state: 'pending', actor: 'worker' },
          { transition_time: '2026-09-28T08:00:20Z', prior_state: 'pending', state: 'summarizing', actor: 'worker' },
          {
            transition_time: '2026-09-28T08:00:50Z',
            prior_state: 'summarizing',
            state: 'failed_summary',
            error_code: 'summary_failed',
            actor: 'worker',
          },
        ],
      }),
    });
    const { router } = renderApp('/events');
    await user.click(await screen.findByRole('button', { name: /Synthetic notice/ }));
    expect(router.state.location.search).toBe(`?open=${EVENT_ID}`);
    const opened = within(await screen.findByRole('dialog', { name: 'Quarterly tax reminder' }));
    expect(opened.getByText('摘要失败，写了 1 次。')).toBeVisible();
    expect(opened.getByText(/已停止自动重试。/)).toBeVisible();
    expect(opened.getByText(EVENT_ID)).toBeVisible();
    expect(opened.getByRole('link', { name: '重试、放弃和全部经过' })).toHaveAttribute('href', `/events/${EVENT_ID}`);
  });

  it('shows the reason and request ID when the list fails', async () => {
    mockApi({ ...DAYS, [EVENTS]: apiError(503, 'UNAVAILABLE', 'req-503') });
    renderApp('/events');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('UNAVAILABLE');
    expect(alert).toHaveTextContent('req-503');
    expect(within(alert).getByRole('button', { name: '重试' })).toBeInTheDocument();
  });
});
