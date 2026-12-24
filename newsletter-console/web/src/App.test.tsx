import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RpcStatusError } from '@ziyixi/proto/http-client';
import { parseStatus } from '@ziyixi/proto/rpc-status';
import { linkOf } from './App.tsx';
import { BLOCKED_RUN, EDITION, fixture, serve, show, world } from './test/world.tsx';

/** A Status answer with this ErrorInfo reason, as the Worker writes it. */
function status(httpStatus: number, reason: string): () => Response {
  return () =>
    Response.json(
      {
        error: {
          code: httpStatus,
          message: '',
          status: 'UNAVAILABLE',
          details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'news.ziyixi.science' }],
        },
      },
      { status: httpStatus },
    );
}

function statusError(httpStatus: number, reason: string): RpcStatusError {
  const parsed = parseStatus(httpStatus, {
    error: {
      code: httpStatus,
      message: '',
      status: 'UNAVAILABLE',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'news.ziyixi.science' }],
    },
  });
  if (parsed === null) throw new Error('synthetic Status did not parse');
  return new RpcStatusError(parsed);
}

describe('the console shell', () => {
  it("names itself in the suite's bar and marks the current page", async () => {
    serve(world());
    show('#/');
    expect(screen.getByRole('heading', { level: 1, name: '每日简报' })).toBeVisible();
    expect(screen.getByRole('link', { name: '跳到正文' })).toHaveAttribute('href', '#main');
    expect(screen.getByRole('button', { name: '阅读，切换应用' })).toBeVisible();
    const pages = within(screen.getByRole('navigation', { name: '每日简报的页面' }));
    expect(pages.getByRole('link', { name: '今天' })).toHaveAttribute('aria-current', 'page');
    expect(pages.getByRole('link', { name: '运行记录' })).not.toHaveAttribute('aria-current');
    expect(document.title).toBe('每日简报 · 阅读');
    expect(await screen.findByText('数据时间')).toBeVisible();
  });

  it('routes the runs, a run and the backup', async () => {
    serve(world());
    show('#/runs');
    expect(document.title).toBe('运行记录 · 每日简报 · 阅读');
    expect(await screen.findByRole('group', { name: '每一次运行' })).toBeVisible();
    cleanup();
    show(`#/${BLOCKED_RUN}`);
    expect(await screen.findByRole('heading', { name: '10月28日 周三' })).toBeVisible();
  });

  it('moves focus to the content from the skip link and stays on the page', async () => {
    serve(world());
    show('#/sources');
    await screen.findByRole('navigation', { name: '看哪个方向' });
    fireEvent.click(screen.getByRole('link', { name: '跳到正文' }));
    expect(window.location.hash).toBe('#/sources');
    expect(document.activeElement).toBe(screen.getByRole('main'));
  });

  it('marks the page an address belongs to: an issue under 期刊, a run under 运行记录', async () => {
    const pages: [string, string][] = [
      ['#/issues', '期刊'],
      [`#/${EDITION.replace('editions/', 'issues/')}`, '期刊'],
      ['#/sources', '来源'],
      ['#/models?time=90d', '模型'],
      [`#/${BLOCKED_RUN}`, '运行记录'],
      ['#/backup', '备份'],
    ];
    for (const [hash, page] of pages) {
      serve(world());
      show(hash);
      expect(
        within(screen.getByRole('navigation', { name: '每日简报的页面' }))
          .getAllByRole('link')
          .filter((link) => link.getAttribute('aria-current') === 'page')
          .map((link) => link.textContent),
      ).toEqual([page]);
      await screen.findByText('数据时间');
      cleanup();
    }
  });

  it('is light whatever the system is set to, with no colours of its own', () => {
    const css = readFileSync(join(import.meta.dirname, 'style.css'), 'utf8');
    expect(css).not.toContain('prefers-color-scheme');
    expect(css).not.toMatch(/^\s*color-scheme:/m);
    // Even the white page under mail and chart images is a shared token (--pc-light-content).
    const own = css.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(own).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
    const page = readFileSync(join(import.meta.dirname, '..', 'index.html'), 'utf8');
    expect(page).toContain('<html lang="zh-CN">');
    expect(page).toContain('<meta name="color-scheme" content="light" />');
  });
});

describe('connection states', () => {
  it('shows the host-down notice, with 服务器 and 个人控制台, when Newsletter does not answer', async () => {
    serve({ '/api/v1/overview': status(503, 'UNAVAILABLE') });
    show('#/');
    expect(await screen.findByRole('heading', { name: /无法连接 Newsletter 引擎/ })).toBeVisible();
    expect(screen.getByText('主机、隧道或正在进行的发布都会造成这种情况。思源笔记里的存档仍可阅读。')).toBeVisible();
    const main = within(screen.getByRole('main'));
    expect(main.getByRole('link', { name: '服务器' })).toHaveAttribute('href', import.meta.env.VITE_FLEET_URL);
    expect(main.getByRole('link', { name: '个人控制台' })).toHaveAttribute('href', import.meta.env.VITE_HOME_URL);
  });

  it('says the transport is not set up while the Worker answers NOT_CONFIGURED', async () => {
    serve({ '/api/v1/overview': status(503, 'NOT_CONFIGURED') });
    show('#/');
    expect(await screen.findByRole('heading', { name: /尚未接通/ })).toBeVisible();
    expect(screen.queryByText(/无法连接/)).toBeNull();
  });

  it('asks for a new login when Access no longer admits the request', async () => {
    serve({ '/api/v1/overview': status(401, 'UNAUTHORIZED') });
    show('#/');
    expect(await screen.findByRole('heading', { name: '登录已过期' })).toBeVisible();
  });

  it('names both causes when fetch itself fails, never claiming the login expired', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    show('#/');
    expect(await screen.findByRole('heading', { name: /无法连接控制台，或登录已过期/ })).toBeVisible();
    expect(screen.queryByRole('heading', { name: '登录已过期' })).toBeNull();
  });

  it('says a refresh failed rather than show the earlier read as current', async () => {
    let reads = 0;
    serve(
      world({
        '/api/v1/overview': () => (reads++ === 0 ? Response.json(fixture('overview')) : status(503, 'UNAVAILABLE')()),
      }),
    );
    show('#/');
    await screen.findByRole('region', { name: '最新一期' });
    expect(screen.queryByText(/刷新失败/)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/^刷新失败：无法连接 Newsletter 引擎。下方保留 .+ 读取的记录。$/)).toBeVisible();
    // The earlier read stays, under that line.
    expect(screen.getByRole('region', { name: '最新一期' })).toBeVisible();
    expect(reads).toBe(2);
  });

  it('reads each answer of the overview read as one connection state', () => {
    expect(linkOf(true, null)).toBe('checking');
    expect(linkOf(false, null)).toBe('connected');
    expect(linkOf(false, statusError(503, 'NOT_CONFIGURED'))).toBe('not_configured');
    expect(linkOf(false, statusError(503, 'UNAVAILABLE'))).toBe('unavailable');
    expect(linkOf(false, statusError(401, 'UNAUTHORIZED'))).toBe('signed_out');
    // fetch refuses to follow Access's redirect to its login page (redirect: 'error'), and fails the same way offline.
    expect(linkOf(false, new TypeError('redirect'))).toBe('unreachable');
    expect(linkOf(false, statusError(500, 'INTERNAL'))).toBe('failed');
    expect(linkOf(false, new Error('unexpected'))).toBe('failed');
  });
});

it('names a failed refresh of the active list even when the overview is fresh', async () => {
  let reads = 0;
  serve(
    world({ '/api/v1/runs': () => (reads++ === 0 ? Response.json(fixture('runs')) : status(503, 'UNAVAILABLE')()) }),
  );
  show('#/runs');
  await waitFor(() => expect(reads).toBe(1));
  fireEvent.click(await screen.findByRole('button', { name: '刷新' }));
  expect(await screen.findByText(/^刷新失败：无法连接 Newsletter 引擎/u)).toBeVisible();
  expect(reads).toBe(2);
});
it.each([
  ['issues', 'editions'],
  ['runs', 'runs'],
  ['backup', 'archiveStatus'],
])('refreshes a visible %s list as time passes', async (place, path) => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const requested = serve(world());
  show('#/' + place);
  const reads = () => requested.filter((u) => u.split('?')[0] === '/api/v1/' + path).length;
  await waitFor(() => expect(reads()).toBe(1));
  await vi.advanceTimersByTimeAsync(120_000);
  await waitFor(() => expect(reads()).toBeGreaterThan(1));
});
