/**
 * 删除这个网站的记录 in 设置 › 网站名单 (views/forget.ts) against the fake API: the question names the pages the pattern
 * covers, one press deletes once, and no view keeps what was deleted.
 */
import { describe, expect, it, vi } from 'vitest';
import { FakeServer, page, settle } from './test/fakeServer.ts';
import { buttonNamed, open, testHost, toastText, type } from './test/helpers.ts';

describe('删除这个网站的记录', () => {
  const NAME = '删除这个网站的记录';
  function server(): FakeServer {
    const fake = new FakeServer();
    fake.settings = Object.assign(fake.settings, { siteOnlyPatterns: ['forum.example.org'] });
    fake.pages = [
      page('a', { site: 'forum.example.org', title: '论坛一' }),
      page('b', { site: 'old.forum.example.org', title: '论坛二' }),
      page('c', { site: 'example.org', title: '别的论坛' }),
    ];
    return fake;
  }
  const forgets = (fake: FakeServer) =>
    fake.calls.filter((call) => call.path.endsWith('/pages:forget')).map((call) => call.body);

  it('asks with the number of pages, then deletes once; Back does not bring the deleted ones up again', async () => {
    const fake = server();
    const host = testHost();
    const root = await open(fake, '/search?q=%E8%AE%BA%E5%9D%9B', host);
    expect(root.querySelector('.results')?.textContent).toContain('论坛一');
    for (const path of ['/', '/settings']) {
      root.querySelector<HTMLAnchorElement>(`a[href="${path}"]`)?.click();
      await settle();
    }
    expect(window.location.pathname).toBe('/settings');
    // Only a 只记网站 pattern has it.
    expect([...root.querySelectorAll('button')].filter((node) => node.textContent === NAME)).toHaveLength(1);
    const button = buttonNamed(root, NAME);
    button.click();
    button.click();
    await settle();
    expect(host.asked).toHaveLength(1);
    expect(host.asked[0]).toContain('删除 forum.example.org（含子域名）的 2 个页面的记录？');
    expect(forgets(fake)).toEqual([
      { site_only_pattern: 'forum.example.org', validate_only: true },
      { site_only_pattern: 'forum.example.org', request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string },
    ]);
    expect(toastText(root)).toBe('已删除 forum.example.org 的 2 个页面');
    expect(button.disabled).toBe(false);
    window.history.go(-2);
    await settle(40);
    expect(window.location.pathname).toBe('/search');
    expect(root.querySelector('.results')?.textContent).toContain('别的论坛');
    expect(root.querySelector('.results')?.textContent).not.toContain('论坛一');
  });

  it('counts again what the store holds, and keeps what is typed', async () => {
    const fake = server();
    fake.status = { pageCount: 3 };
    fake.backup = Object.assign(fake.backup, { connected: true, pendingCount: 0 });
    const root = await open(fake, '/settings');
    const pages = () => root.querySelector('.kpis')?.textContent ?? '';
    expect(pages()).toContain('页面3访问');
    const field = root.querySelector<HTMLInputElement>('input[aria-label="网站或网址前缀"]');
    if (field === null) throw new Error('no field');
    type(field, 'half.exa');
    fake.status = { pageCount: 1 };
    buttonNamed(root, NAME).click();
    await settle();
    expect(pages()).toContain('页面1访问');
    expect([field.isConnected, field.value]).toEqual([true, 'half.exa']);
  });

  it('deletes nothing when the owner says no', async () => {
    const fake = server();
    const root = await open(fake, '/settings', testHost(false));
    buttonNamed(root, NAME).click();
    await settle();
    expect(forgets(fake)).toEqual([{ site_only_pattern: 'forum.example.org', validate_only: true }]);
    expect(buttonNamed(root, NAME).disabled).toBe(false);
  });

  it('never asks on the page the owner went to while the pages were counted', async () => {
    const fake = server();
    const host = testHost();
    const root = await open(fake, '/settings', host);
    const answer = globalThis.fetch;
    let count = () => {};
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      if (input.endsWith('/pages:forget'))
        await new Promise<void>((resolve) => {
          count = resolve;
        });
      return answer(input, init);
    });
    buttonNamed(root, NAME).click();
    root.querySelector<HTMLAnchorElement>('a[href="/"]')?.click();
    await settle();
    expect(window.location.pathname).toBe('/');
    count();
    await settle();
    expect(host.asked).toEqual([]);
    expect(forgets(fake)).toEqual([{ site_only_pattern: 'forum.example.org', validate_only: true }]);
  });

  it('says what goes on by itself, and when nothing is there', async () => {
    const fake = server();
    fake.forgetBatch = 1;
    const root = await open(fake, '/settings');
    buttonNamed(root, NAME).click();
    await settle();
    expect(toastText(root)).toBe('已删除 1 个页面，其余 1 个会在后台陆续删完');
    fake.pages = [];
    buttonNamed(root, NAME).click();
    await settle();
    expect(toastText(root)).toBe('forum.example.org 没有可删除的记录');
  });
});
