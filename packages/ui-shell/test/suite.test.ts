import { describe, expect, it } from 'vitest';
import { APPS, MAIL_SUITE, mailSuite } from '../src/index.ts';

const at = (app: 'mail-hero' | 'todofy' | 'mailsort', pathname: string) =>
  mailSuite(app, pathname, { hostname: `${app}.example.org` });

describe('the 邮件 suite', () => {
  it('keeps at most six tabs, 运行 last, every page on a listed suite app', () => {
    expect(MAIL_SUITE.map((tab) => tab.label)).toEqual(['收件箱', '摘要', '日报', '分拣', '投递', '运行']);
    const ids = new Set(APPS.map((app) => app.id));
    for (const tab of MAIL_SUITE) {
      for (const page of [tab, ...tab.pages]) {
        expect(ids.has(page.app), page.label).toBe(true);
        expect(page.path, page.label).toMatch(/^\/[a-z]+$/);
      }
      // A tab opens its first page.
      if (tab.pages.length > 0) expect([tab.app, tab.path]).toEqual([tab.pages[0]?.app, tab.pages[0]?.path]);
    }
  });

  it('marks the tab and the page an address belongs to, with paths on the same app and full addresses elsewhere', () => {
    const nav = at('todofy', '/events/7');
    expect(nav.tab).toBe('摘要');
    expect(nav.tabs.filter((tab) => tab.current).map((tab) => tab.label)).toEqual(['摘要']);
    expect(nav.pages.map((page) => [page.label, page.current, page.href])).toEqual([
      ['关注', false, '/attention'],
      ['事件', true, '/events'],
    ]);
    expect(nav.tabs.map((tab) => [tab.label, tab.sameApp, tab.href])).toEqual([
      ['收件箱', false, 'https://mail-hero.example.org/inbox'],
      ['摘要', true, '/attention'],
      ['日报', true, '/digest'],
      ['分拣', false, 'https://sort.example.org/overview'],
      ['投递', false, 'https://mail-hero.example.org/dashboard'],
      ['运行', true, '/health'],
    ]);
  });

  it("puts each app's settings under 运行, with the other apps' run pages beside them", () => {
    const nav = at('mail-hero', '/settings');
    expect(nav.tab).toBe('运行');
    expect(nav.pages.map((page) => [page.label, page.current, page.sameApp, page.href])).toEqual([
      ['摘要健康', false, false, 'https://todofy.example.org/health'],
      ['模型预算', false, false, 'https://todofy.example.org/budget'],
      ['摘要设置', false, false, 'https://todofy.example.org/setup'],
      ['收件设置', true, true, '/settings'],
      ['分拣设置', false, false, 'https://sort.example.org/settings'],
    ]);
    expect(at('mailsort', '/settings').pages.find((page) => page.current)?.label).toBe('分拣设置');
    // 运行 opens this app's own run page; a tab with no page here opens the suite app that has it.
    expect(at('mailsort', '/overview').tabs.map((tab) => tab.href)).toEqual([
      'https://mail-hero.example.org/inbox',
      'https://todofy.example.org/attention',
      'https://todofy.example.org/digest',
      '/overview',
      'https://mail-hero.example.org/dashboard',
      '/settings',
    ]);
    expect(at('mail-hero', '/inbox').tabs.at(-1)?.href).toBe('/settings');
    expect(at('todofy', '/more').tab).toBe('运行');
  });

  it('files a message under 收件箱, the review list under 分拣 › 概览, and nothing else under a tab', () => {
    expect(at('mail-hero', '/messages/abc').tab).toBe('收件箱');
    expect(at('mail-hero', '/messages/abc').pages).toEqual([]);
    expect(at('mailsort', '/review').pages.find((page) => page.current)?.label).toBe('概览');
    expect(at('mail-hero', '/deliveries/9').pages.find((page) => page.current)?.label).toBe('记录');
    // /setup on Mail Hero is its connection guide, under 收件设置; on Todofy it is its own settings page.
    expect(at('mail-hero', '/setup').pages.find((page) => page.current)?.label).toBe('收件设置');
    expect(at('todofy', '/setup').pages.find((page) => page.current)?.label).toBe('摘要设置');
    const lost = at('todofy', '/nowhere');
    expect([lost.tab, lost.pages, lost.tabs.some((tab) => tab.current)]).toEqual([null, [], false]);
  });
});
