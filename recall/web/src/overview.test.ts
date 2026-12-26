/**
 * The first screen against the fake API: its two reads, the facts, the charts' numbers, the search box, the windows (an
 * hour, a day, a site: one at a time, changed by a pick inside, closed on leaving) and today's diary under it, also
 * when the charts cannot be read.
 */
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { expect, it } from 'vitest';
import { FakeServer, NOW, page, pageId, settle, visit } from './test/fakeServer.ts';
import { buttonNamed, open, press as pressKey, testHost, type } from './test/helpers.ts';

const PHONE = { deviceId: '00000000-0000-4000-8000-0000000000bb', deviceLabel: 'iPhone' };

/** Three days of synthetic reading, on two devices. */
function server(): FakeServer {
  const fake = new FakeServer();
  fake.pages = [
    page('pr', { site: 'code.example', title: 'Fix the alarm' }),
    page('guide', { site: 'docs.example', title: '指南' }),
  ];
  fake.visits = [
    visit('guide', [['2026-10-07 21:00', '2026-10-07 22:30']], { site: 'docs.example', title: '指南' }),
    visit('pr', [['2026-10-08 10:00', '2026-10-08 10:30']], { site: 'code.example', title: 'Fix the alarm' }),
    visit('guide', [['09:10', '09:40']], { site: 'docs.example', title: '指南' }),
    visit('pr', [['09:30', '09:45']], { site: 'code.example', title: 'Fix the alarm', ...PHONE }),
    visit('pr', [['14:00', '14:20']], { site: 'code.example', title: 'Fix the alarm' }),
  ];
  return fake;
}

const dialogs = () => [...document.querySelectorAll('dialog')];

/** The one open window. */
function opened(): HTMLElement {
  expect(dialogs()).toHaveLength(1);
  return dialogs()[0]!;
}

/** A chart's mark by its name. */
function mark(root: ParentNode, name: string): SVGElement {
  const found = [...root.querySelectorAll<SVGElement>('.pc-chart [role="button"]')].find((node) =>
    node.getAttribute('aria-label')?.startsWith(name),
  );
  if (found === undefined) throw new Error(`no mark ${name}`);
  return found;
}

function press(node: Element): void {
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
}

const text = (node: Element | null | undefined) => node?.textContent ?? '';
const chartPanel = (root: ParentNode, name: string) => root.querySelector(`.pc-panel[aria-label="${name}"]`);

it('draws two weeks from one read of the hours, over today’s diary', async () => {
  const fake = server();
  const root = await open(fake, '/');
  expect(fake.searches('/api/v1/activity').map((url) => url.searchParams.get('start_time'))).toEqual([
    '2026-09-25T16:00:00Z',
  ]);
  expect(fake.searches('/api/v1/pages/-/visits')).toHaveLength(1);
  // Today: 09:10 to 09:45 on two devices, and 20 minutes.
  expect(text(root.querySelector('.overview'))).toContain('今天 55 分');
  expect(text(root.querySelector('.overview'))).toContain('一共 1,234 页');
  expect(text(root.querySelector('.overview'))).toContain('归档 已全部备份');
  expect(text(chartPanel(root, '这一周都在什么时候看'))).toContain('合计 2 小时 55 分');
  expect(mark(root, '10/9 周五 9 点').getAttribute('aria-label')).toContain('35 分');
  expect(text(chartPanel(root, '每天看多久'))).toContain('从 10/7 开始记录');
  expect(mark(chartPanel(root, '每天看多久')!, '10/9').getAttribute('aria-label')).toContain('iPhone 15 分');
  // The latest visit of each page, linked to the page.
  const recent = [...(chartPanel(root, '最近看过')?.querySelectorAll('a') ?? [])];
  expect(recent.map((link) => link.getAttribute('href'))).toEqual([
    `/pages/${pageId('pr')}`,
    `/pages/${pageId('guide')}`,
  ]);
  expect(text(root.querySelector('.day-summary'))).toContain('2 个网站');
});

it('Back from an open hour closes it without leaving the overview', async () => {
  const root = await open(server(), '/');
  press(mark(root, '10/9 周五 9 点'));
  await settle();
  expect(text(opened().querySelector('h2'))).toContain('09:00');
  window.history.back();
  await settle(60);
  expect(dialogs()).toHaveLength(0);
  expect(window.location.pathname).toBe('/');
  expect(root.querySelector('.overview')).not.toBeNull();
});

it('Back restores a site after a page, then the original hour, then the overview', async () => {
  const root = await open(server(), '/');
  press(mark(root, '10/9 周五 9 点'));
  await settle();
  press(mark(opened(), '指南'));
  await settle();
  expect(text(opened().querySelector('h2'))).toBe('docs.example');
  opened().scrollTop = 46;
  opened().querySelector<HTMLAnchorElement>('a.pc-chart-row')?.click();
  await settle();
  expect(window.location.pathname).toBe('/pages/' + pageId('guide'));
  expect(dialogs()).toHaveLength(0);
  window.history.back();
  await settle(65);
  expect(text(opened().querySelector('h2'))).toBe('docs.example');
  expect(opened().scrollTop).toBe(46);
  window.history.back();
  await settle(65);
  expect(text(opened().querySelector('h2'))).toContain('09:00');
  window.history.back();
  await settle(65);
  expect(dialogs()).toHaveLength(0);
  expect(window.location.pathname).toBe('/');
});

it('keeps a day open on return and restores it from the full diary, including Forward', async () => {
  const fake = server();
  let now = NOW;
  const root = await open(fake, '/', { ...testHost(), now: () => now });
  press(mark(chartPanel(root, '每天看多久') ?? root, '10/9'));
  const count = fake.calls.length;
  now += 6 * 60_000;
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(fake.calls).toHaveLength(count);
  buttonNamed(opened(), '打开这一天').click();
  await settle();
  expect(window.location.pathname).toBe('/day/2026-10-09');
  window.history.back();
  await settle(40);
  expect(text(opened().querySelector('h2'))).toBe('10月9日 周五');
  buttonNamed(opened(), '关闭').click();
  await settle(40);
  expect(dialogs()).toHaveLength(0);
  expect(window.location.pathname).toBe('/');
  window.history.forward();
  await settle(40);
  expect(text(opened().querySelector('h2'))).toBe('10月9日 周五');
  buttonNamed(opened(), '关闭').click();
  await settle(40);
});

it('opens an hour minute by minute, and from it a site, in one window', async () => {
  const fake = server();
  const root = await open(fake, '/');
  press(mark(root, '10/9 周五 9 点'));
  await settle();
  const window_ = opened();
  expect(text(window_.querySelector('h2'))).toBe('10月9日 周五 09:00–10:00');
  expect(text(window_)).toContain('看了 35 分，2 个网站，2 个页面');
  const asked = fake.searches('/api/v1/pages/-/visits').at(-1);
  expect(asked?.searchParams.get('start_time')).toBe('2026-10-09T01:00:00Z');
  expect(asked?.searchParams.get('end_time')).toBe('2026-10-09T02:00:00Z');
  press(mark(window_, '指南'));
  await settle();
  expect(text(opened().querySelector('h2'))).toBe('docs.example');
  expect(text(window_)).toContain('这两周看了 2 小时');
  expect(text(window_)).toContain('10/9 看过的页面');
  // Another day of the same site.
  press(mark(window_, '10/8'));
  await settle();
  expect(text(opened())).toContain('这天没有看过');
});

it('says how much still waits for Dropbox, not when its last file went there', async () => {
  const fake = server();
  fake.backup = Object.assign(fake.backup, { pendingCount: 500, lastUploadTime: timestampFromMs(NOW) });
  expect(text((await open(fake, '/')).querySelector('.overview'))).toContain('归档 待备份 500+ 条');
  fake.backup = Object.assign(fake.backup, { connected: false });
  expect(text((await open(fake, '/')).querySelector('.overview'))).toContain('归档 还没有');
});

it('says that an hour of many sites and pages shows the longest ones, and how many pages more it has', async () => {
  const fake = server();
  const minute = (n: number) => `10:${String(n).padStart(2, '0')}`;
  for (let n = 0; n < 25; n += 1) {
    const site = `s${String(n % 11)}.example`;
    fake.visits.push(visit(`many${String(n)}`, [[minute(n), minute(n + 1)]], { site }));
  }
  const root = await open(fake, '/');
  press(mark(root, '10/9 周五 10 点'));
  await settle();
  const pages = Number(/(\d+) 个页面/.exec(text(opened()))?.[1]);
  expect(pages).toBeGreaterThanOrEqual(25);
  expect(opened().querySelectorAll('a.pc-chart-row')).toHaveLength(12);
  expect(text(opened())).toContain('看得最久的 12 页');
  expect(text(opened())).toContain('图里是看得最久的 10 个网站');
  buttonNamed(opened(), `还有 ${String(pages - 12)} 页，打开这一天`).click();
  await settle();
  expect(window.location.pathname).toBe('/day/2026-10-09');
});

it('turns an hour to the ones beside it with ‹ ›, in one step of Back', async () => {
  const fake = server();
  fake.visits.push(visit('guide', [['2026-10-08 23:40', '00:10']], { site: 'docs.example', title: '指南' }));
  const root = await open(fake, '/');
  press(mark(root, '10/9 周五 1 点'));
  await settle();
  const window_ = opened();
  const turn = async (name: string) => {
    buttonNamed(window_, name).click();
    await settle();
    return text(opened().querySelector('h2'));
  };
  expect(text(window_)).toContain('这一小时没有记录');
  expect(await turn('前一小时')).toBe('10月9日 周五 00:00–01:00');
  expect(text(window_)).toContain('看了 10 分，1 个网站，1 个页面');
  // Over midnight, the button kept in hand.
  expect(await turn('前一小时')).toBe('10月8日 周四 23:00–00:00');
  expect(document.activeElement).toBe(buttonNamed(window_, '前一小时'));
  expect(text(window_)).toContain('看了 20 分');
  expect(await turn('后一小时')).toBe('10月9日 周五 00:00–01:00');
  // A page opened from here comes back here; the next Back is the overview.
  opened().querySelector<HTMLAnchorElement>('a.pc-chart-row')?.click();
  await settle();
  window.history.back();
  await settle(65);
  expect(text(opened().querySelector('h2'))).toBe('10月9日 周五 00:00–01:00');
  window.history.back();
  await settle(65);
  expect(dialogs()).toHaveLength(0);
  expect(window.location.pathname).toBe('/');
});

it('ends ‹ › at the first record and at the hour that runs', async () => {
  const root = await open(server(), '/');
  press(mark(root, '10/7 周三 21 点'));
  await settle();
  expect(buttonNamed(opened(), '前一小时').disabled).toBe(true);
  expect(buttonNamed(opened(), '后一小时').disabled).toBe(false);
  buttonNamed(opened(), '关闭').click();
  await settle(40);
  press(mark(root, '10/9 周五 14 点'));
  await settle();
  expect(buttonNamed(opened(), '后一小时').disabled).toBe(true);
  expect(buttonNamed(opened(), '前一小时').disabled).toBe(false);
});

it.each([12, 13])('says when a day with %i sites is cut to the longest twelve', async (count) => {
  const fake = server();
  fake.visits = Array.from({ length: count }, (_, i) =>
    visit(`site${String(i)}`, [['10:00', '10:01']], { site: `s${String(i)}.example` }),
  );
  const root = await open(fake, '/');
  press(mark(chartPanel(root, '每天看多久')!, '10/9'));
  expect(text(opened()).includes('图里是看得最久的 12 个网站')).toBe(count > 12);
  expect(opened().querySelectorAll('button.pc-chart-row')).toHaveLength(12);
});

it('opens a day by device, and leaving for its page closes the window', async () => {
  const root = await open(server(), '/');
  press(mark(chartPanel(root, '每天看多久')!, '10/9'));
  const window_ = opened();
  expect(text(window_.querySelector('h2'))).toBe('10月9日 周五');
  expect(text(window_)).toContain('看了 55 分');
  expect(mark(window_, '9 点').getAttribute('aria-label')).toContain('MacBook · 工作 30 分');
  buttonNamed(window_, '打开这一天').click();
  await settle();
  expect(dialogs()).toHaveLength(0);
  expect(window.location.pathname).toBe('/day/2026-10-09');
  expect(root.querySelector('.overview')).toBeNull();
});

it('moves inside a chart and a window with ← →, and not to another day', async () => {
  const root = await open(server(), '/');
  mark(root, '10/9 周五 10 点').focus();
  pressKey('ArrowLeft');
  await settle();
  expect(document.activeElement?.getAttribute('aria-label')).toContain('10/9 周五 9 点');
  expect(window.location.pathname).toBe('/');
  press(mark(root, '10/9 周五 9 点'));
  await settle();
  const window_ = opened();
  mark(window_, '指南').focus();
  pressKey('ArrowLeft');
  window_.querySelector('a')?.focus();
  pressKey('ArrowLeft');
  await settle();
  expect(opened()).toBe(window_);
  expect(window.location.pathname).toBe('/');
});

it('opens a site from the address, with its pages and the way to all of them', async () => {
  const fake = server();
  // The window's time is that of docs.example itself; a subdomain is another site.
  fake.pages.push(page('api', { site: 'api.docs.example', title: '接口' }));
  fake.visits.push(visit('api', [['10:00', '10:20']], { site: 'api.docs.example', title: '接口' }));
  const root = await open(fake, '/?site=docs.example');
  expect(text(opened())).not.toContain('接口');
  const link = opened().querySelector('a');
  expect(text(link)).toContain('指南');
  expect(link?.getAttribute('href')).toBe(`/pages/${pageId('guide')}`);
  buttonNamed(opened(), '在查找里看全部').click();
  await settle();
  expect(dialogs()).toHaveLength(0);
  expect(`${window.location.pathname}${window.location.search}`).toBe('/search?site=docs.example&exact=1');
  expect(root.querySelector('.results')).not.toBeNull();
});

it('searches from the box, an operator as a filter', async () => {
  const root = await open(server(), '/');
  const box = root.querySelector<HTMLInputElement>('.overview input[type="search"]')!;
  type(box, 'alarm site:code.example');
  box.form?.requestSubmit();
  await settle();
  expect(window.location.pathname).toBe('/search');
  expect(new URLSearchParams(window.location.search).get('q')).toBe('alarm');
  expect(new URLSearchParams(window.location.search).get('site')).toBe('code.example');
});

it('keeps the diary when the charts cannot be read, and shows none of them for one device or hour', async () => {
  const fake = server();
  fake.activityFails = true;
  const root = await open(fake, '/');
  expect(root.querySelector('.overview [role="alert"]')).not.toBeNull();
  expect(text(root.querySelector('.day-summary'))).toContain('2 个网站');
  fake.activityFails = false;
  buttonNamed(root.querySelector('.overview')!, '重试').click();
  await settle();
  expect(chartPanel(root, '看得最久的网站')).not.toBeNull();
  const device = await open(server(), `/?device=${PHONE.deviceId}`);
  expect(device.querySelector('.overview')).toBeNull();
  expect(text(device.querySelector('.day-summary'))).toContain('1 个网站');
});

it('says how the archive stands when nothing was uploaded yet', async () => {
  const fake = server();
  fake.backup = { ...fake.backup, connected: false };
  delete fake.backup.lastUploadTime;
  fake.status = { firstVisitTime: timestampFromMs(NOW - 1000) };
  const root = await open(fake, '/');
  expect(text(root.querySelector('.overview'))).toContain('归档 还没有');
});
