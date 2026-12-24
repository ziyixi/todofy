import { describe, expect, it } from 'vitest';
import { APPS, GROUPS, ICONS, SUITES, appUrl, hashRoute, suiteNav, suiteOf } from '../src/index.ts';
import { switcherCurrent, switcherRows } from '../src/suite.ts';

const at = (app: string, route: string) => suiteNav(app, route, { hostname: `${app}.example.org` });

describe('the suites', () => {
  it('keep at most six tabs, each with a mark, every page on a listed app and none on two tabs', () => {
    expect(SUITES.map((suite) => [suite.name, suite.tabs.map((tab) => tab.label)])).toEqual([
      ['邮件', ['总览', '来信', '日报', '投递', '设置']],
      ['阅读', ['每日简报', '网页监视', '浏览记录', '查找']],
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

  it('are one per suite, where its first app stood, and one per app outside them', () => {
    const rows = switcherRows(APPS, here);
    const drawn = rows.map((row) => [row.group, row.name, row.href]);
    expect(drawn.slice(0, 4)).toEqual([
      ['work', '任务', 'https://tasks.example.org/'],
      ['work', '自动化', 'https://flows.example.org/'],
      ['mail', '邮件', 'https://sort.example.org/overview'],
      ['info', '阅读', 'https://news.example.org/#/'],
    ]);
    expect(drawn).toContainEqual(['platform', '个人控制台', 'https://home.example.org/#/']);
    // Every other app, a new one too, has the one row its line in APPS says; the component library has none.
    const alone = APPS.filter((app) => suiteOf(app.id) === undefined && app.id !== 'ui');
    for (const app of alone)
      expect(drawn, app.id).toContainEqual([app.group, app.name, `https://${app.host}.example.org${app.path}`]);
    expect(drawn).toHaveLength(alone.length + SUITES.length);
    for (const row of rows) expect(GROUPS.map((group) => group.id)).toContain(row.group);
  });

  it('stand in one group: a suite’s switcher tabs are on apps of its own group', () => {
    for (const suite of SUITES) {
      const groups = new Set(suite.tabs.map((tab) => APPS.find((app) => app.id === tab.app)?.group));
      expect(groups.size, suite.name).toBe(1);
      expect(switcherCurrent(APPS, suite.tabs[0]!.app).group, suite.name).toBe([...groups][0]);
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
      if (app.id === 'ui') continue;
      expect(suiteOf(app.id) !== undefined || rows.has(appUrl(app, here)), app.id).toBe(true);
    }
  });
});
