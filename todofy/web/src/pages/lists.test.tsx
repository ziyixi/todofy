import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MAIL_SUITE } from '@ziyixi/ui-shell';
import { describe, expect, it } from 'vitest';
import { routes } from '../routes';
import { EVENT_ID, eventSummary, OTHER_EVENT_ID } from '../test/fixtures';
import { apiError, mockApi, renderApp } from '../test/harness';

/** Another suite app's page in this page's zone (the other repository's name is not written in this source tree). */
const away = (host: string, path: string): unknown =>
  expect.stringMatching(new RegExp(`^https://${host}\\.localhost${path}$`));
const INBOX_HOST = '[a-z]+-[a-z]+';

describe('shell', () => {
  it("lands on 摘要 › 关注 with the 邮件 suite's tabs and the attention badge", async () => {
    mockApi({ 'GET /api/v1/mailEvents': {} });
    const { router } = renderApp('/');
    expect(await screen.findByRole('heading', { name: '需要关注' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/attention');
    const appbar = screen.getByRole('navigation', { name: '主导航' });
    expect(await within(appbar).findByLabelText('2 个需关注')).toBeInTheDocument();
    // This app's pages are router paths; the suite's other apps open at their own address in this page's zone.
    expect(
      within(appbar)
        .getAllByRole('link')
        .map((tab) => [tab.textContent, tab.getAttribute('href'), tab.getAttribute('aria-current')]),
    ).toEqual([
      ['收件箱', away(INBOX_HOST, '/inbox'), null],
      ['摘要2', '/attention', 'page'],
      ['日报', '/digest', null],
      ['分拣', away('sort', '/overview'), null],
      ['投递', away(INBOX_HOST, '/dashboard'), null],
      ['运行', '/health', null],
    ]);
    const pages = screen.getByRole('navigation', { name: '摘要的页面' });
    expect(
      within(pages)
        .getAllByRole('link')
        .map((tab) => [tab.textContent, tab.getAttribute('aria-current')]),
    ).toEqual([
      ['关注2', 'page'],
      ['事件', null],
    ]);
  });

  it('puts the app switcher in the shared app bar, 运行 over health, budget and settings, and names the browser tab after the page', () => {
    mockApi({});
    renderApp('/budget');
    expect(screen.getByRole('button', { name: '邮件 › 摘要，切换应用' })).toHaveAttribute('aria-expanded', 'false');
    const run = screen.getByRole('navigation', { name: '运行的页面' });
    expect(
      within(run)
        .getAllByRole('link')
        .map((tab) => [tab.textContent, tab.getAttribute('href'), tab.getAttribute('aria-current')]),
    ).toEqual([
      ['摘要健康', '/health', null],
      ['模型预算', '/budget', 'page'],
      ['摘要设置', '/setup', null],
      ['收件设置', away(INBOX_HOST, '/settings'), null],
      ['分拣设置', away('sort', '/settings'), null],
    ]);
    expect(document.title).toBe('预算 · 邮件 › 摘要');
  });

  it('serves every page the 邮件 suite opens on this app', () => {
    const paths = MAIL_SUITE.flatMap((tab) => [tab, ...tab.pages])
      .filter((page) => page.app === 'todofy')
      .map((page) => page.path);
    expect(new Set(paths)).toEqual(new Set(['/attention', '/events', '/digest', '/health', '/budget', '/setup']));
    const known = routes[0]?.children?.map((route) => `/${route.path ?? ''}`) ?? [];
    for (const path of paths) expect(known, path).toContain(path);
  });
});

describe('attention page', () => {
  it('shows cards with the short ID, state and the Chinese error explanation', async () => {
    const { calls } = mockApi({
      'GET /api/v1/mailEvents': {
        mail_events: [
          eventSummary(),
          eventSummary({
            name: `mailEvents/${OTHER_EVENT_ID}`,
            state: 'failed_summary',
            error_code: 'llm_request_rejected',
          }),
        ],
      },
    });
    renderApp('/attention');
    const cards = await screen.findAllByRole('link', { name: /f8c1e9a0/ });
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveAttribute('href', `/events/${EVENT_ID}`);
    expect(cards[0]).toHaveTextContent('摘要失败');
    expect(cards[0]).toHaveTextContent('模型暂时不可用');
    expect(cards[1]).toHaveTextContent('模型拒绝请求');
    expect(calls.find((call) => call.path === '/api/v1/mailEvents')?.search).toBe(
      '?page_size=50&filter=attention%20%3D%20true',
    );
  });

  it('shows the reason and request ID when the list fails', async () => {
    mockApi({ 'GET /api/v1/mailEvents': apiError(503, 'UNAVAILABLE', 'req-503') });
    renderApp('/attention');
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('UNAVAILABLE');
    expect(alert).toHaveTextContent('req-503');
    expect(within(alert).getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('says so when nothing needs attention', async () => {
    mockApi({ 'GET /api/v1/mailEvents': {} });
    renderApp('/attention');
    expect(await screen.findByText('一切正常')).toBeInTheDocument();
  });
});

describe('events page', () => {
  it('filters by state and pages with the page token', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /api/v1/mailEvents': (call) =>
        call.search.includes('page_token=')
          ? {
              mail_events: [
                eventSummary({ name: `mailEvents/${OTHER_EVENT_ID}`, state: 'complete', error_code: undefined }),
              ],
            }
          : { mail_events: [eventSummary({ state: 'complete', error_code: undefined })], next_page_token: 'next-1' },
    });
    const { router } = renderApp('/events');
    await screen.findByRole('link', { name: /f8c1e9a0/ });

    await user.click(screen.getByRole('button', { name: '已完成' }));
    expect(router.state.location.search).toBe('?state=complete');
    expect(screen.getByRole('button', { name: '已完成' })).toHaveAttribute('aria-pressed', 'true');
    await screen.findByRole('button', { name: '加载更多' });

    await user.click(screen.getByRole('button', { name: '加载更多' }));
    expect(await screen.findAllByRole('link', { name: /f8c1e9a0/ })).toHaveLength(2);
    const searches = calls.filter((call) => call.path === '/api/v1/mailEvents').map((call) => call.search);
    expect(searches).toContain('?page_size=50&filter=state%20%3D%20COMPLETE');
    expect(searches).toContain('?page_size=50&page_token=next-1&filter=state%20%3D%20COMPLETE');
    expect(screen.queryByRole('button', { name: '加载更多' })).not.toBeInTheDocument();
  });
});
