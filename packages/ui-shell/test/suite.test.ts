import { describe, expect, it } from 'vitest';
import { APPS, ICONS, SUITES, appUrl, hashRoute, suiteNav, suiteOf } from '../src/index.ts';
import { switcherCurrent, switcherRows } from '../src/suite.ts';

const at = (app: string, route: string) => suiteNav(app, route, { hostname: `${app}.example.org` });

describe('the suites', () => {
  it('keep at most six tabs, each with a mark, every page on a listed app and none on two tabs', () => {
    expect(SUITES.map((suite) => [suite.name, suite.tabs.map((tab) => tab.label)])).toEqual([
      ['邮件', ['总览', '来信', '日报', '投递', '设置']],
      ['阅读', ['每日简报', '书架', '网页监视', '浏览记录', '查找']],
      ['个人控制台', ['总览', '服务器', '模型', '存储', '用量', '发布']],
    ]);
    const ids = new Set(APPS.map((app) => app.id));
    const seen = new Set<string>();
    for (const tab of SUITES.flatMap((suite) => suite.tabs)) {
      expect(Object.keys(ICONS), tab.label).toContain(tab.icon);
      // A tab opens its first page.
      if (tab.pages.length > 0) expect([tab.app, tab.path]).toEqual([tab.pages[0]?.app, tab.pages[0]?.path]);
      for (const page of tab.pages.length > 0 ? tab.pages : [tab]) {
        expect(ids.has(page.app), page.label).toBe(true);
        expect(page.path, page.label).toMatch(/^\/(?:[a-z]*|#\/?[a-z]*)$/);
        // The service answers there itself, with JSON and no way back.
        expect([page.path, ...(page.also ?? [])], page.label).not.toContain('/health');
        expect(seen.has(`${page.app}${page.path}`), page.label).toBe(false);
        seen.add(`${page.app}${page.path}`);
      }
    }
  });

  it('mark the tab and the page an address belongs to, with paths on the same app and full addresses elsewhere', () => {
    const nav = at('todofy', '/events/7');
    expect(nav.tab).toBe('日报');
    expect(nav.title).toBe('事件 · 日报 · 邮件');
    expect(nav.pages.map((page) => [page.label, page.current, page.href])).toEqual([
      ['日报', false, '/digest'],
      ['事件', true, '/events'],
    ]);
    expect(nav.tabs.map((tab) => [tab.label, tab.current, tab.sameApp, tab.href])).toEqual([
      ['总览', false, false, 'https://sort.example.org/overview'],
      ['来信', false, false, 'https://mail-hero.example.org/inbox'],
      ['日报', true, true, '/digest'],
      ['投递', false, false, 'https://mail-hero.example.org/dashboard'],
      ['设置', false, false, 'https://sort.example.org/labels'],
    ]);
  });

  it('follow an app that routes by the hash, whatever follows the page in it', () => {
    expect(hashRoute({ hash: '' })).toBe('/#/');
    expect(hashRoute({ hash: '#/issues?month=2026-12' })).toBe('/#/issues');
    expect(at('home', hashRoute({ hash: '#/usage/worker/tasks' })).title).toBe('用量 · 个人控制台');
    expect(at('home', '/#/').title).toBe('总览 · 个人控制台');
    expect(at('home', '/#/apps/tasks').title).toBe('应用 · 总览 · 个人控制台');
    // 存储's pages are on two apps.
    expect(at('home', '/#/backups').pages.map((page) => [page.label, page.current, page.href])).toEqual([
      ['概览', false, 'https://storage.example.org/#overview'],
      ['密钥', false, 'https://storage.example.org/#keys'],
      ['活动', false, 'https://storage.example.org/#activity'],
      ['备份', true, '/#/backups'],
    ]);
    expect(at('storage', '/').tab).toBe('存储');
  });

  it('file a message under 来信, a day of browsing under 浏览记录, and an unknown address under no tab', () => {
    expect([at('mail-hero', '/messages/abc').tab, at('mail-hero', '/messages/abc').pages]).toEqual(['来信', []]);
    expect(at('recall', '/day/2026-12-01').title).toBe('浏览记录 · 阅读');
    expect(at('recall', '/search').tab).toBe('查找');
    // /setup is Mail Hero's connection guide, under 收件设置; on Todofy it is its own settings page.
    expect(at('mail-hero', '/setup').pages.find((page) => page.current)?.label).toBe('收件设置');
    expect(at('todofy', '/setup').pages.find((page) => page.current)?.label).toBe('摘要设置');
    const lost = at('watch', '/nowhere');
    expect([lost.tab, lost.pages, lost.tabs.some((tab) => tab.current), lost.title]).toEqual([null, [], false, '阅读']);
    expect(() => at('tasks', '/')).toThrow('tasks is in no suite');
  });
});

describe("the switcher's rows", () => {
  const here = { hostname: 'tasks.example.org' };

  it('are a short list of the suites and the apps opened every day, and under it the rest', () => {
    const rows = switcherRows(APPS, here);
    const shown = (more: boolean) => rows.filter((row) => row.more === more).map((row) => [row.name, row.href]);
    expect(shown(false)).toEqual([
      ['任务', 'https://tasks.example.org/'],
      ['邮件', 'https://sort.example.org/overview'],
      ['阅读', 'https://news.example.org/#/'],
      ['钱的流向', 'https://money.example.org/'],
      ['个人控制台', 'https://home.example.org/#/'],
    ]);
    expect(shown(true)).toEqual([
      ['自动化', 'https://flows.example.org/'],
      ['练琴', 'https://piano.example.org/'],
      ['个人网站', 'https://www.example.org/'],
      ['组件库', 'https://ui.example.org/'],
      ['短链接', 'https://s.example.org/_/'],
      ['程序入口', 'https://api.example.org/'],
      ['记忆', 'https://memory.example.org/'],
    ]);
    // Only the public site has no switcher that leads back.
    expect(rows.filter((row) => row.site).map((row) => row.name)).toEqual(['个人网站']);
  });

  it('keep a suite whole: its apps are of one group and none of them is marked for the second part', () => {
    for (const suite of SUITES) {
      const pages = suite.tabs.flatMap((tab) => [tab, ...tab.pages]);
      const apps = APPS.filter((app) => pages.some((page) => page.app === app.id));
      expect(new Set(apps.map((app) => app.group)).size, suite.name).toBe(1);
      expect(
        apps.filter((app) => app.more === true || app.site === true),
        suite.name,
      ).toEqual([]);
    }
  });

  it('name the page’s suite, or the app itself outside one', () => {
    expect(switcherCurrent(APPS, 'mailsort').name).toBe('邮件');
    expect(switcherCurrent(APPS, 'tasks').name).toBe('任务');
    expect(switcherCurrent(APPS, 'ui').name).toBe('组件库');
    expect(() => switcherCurrent(APPS, 'nope')).toThrow('unknown app nope');
  });

  it('cover every listed app: each opens from a row or from a tab of its suite', () => {
    const rows = new Set(switcherRows(APPS, here).map((row) => row.href));
    for (const app of APPS) {
      expect(suiteOf(app.id) !== undefined || rows.has(appUrl(app, here)), app.id).toBe(true);
    }
  });
});
