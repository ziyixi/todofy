/**
 * The shell against the fake API: the 阅读 suite's bar (its links only marked, so a tab chosen by keyboard keeps the focus), the quiet
 * status line and its problems (a device that stopped, the Dropbox backup not connected or a day behind, storage near
 * its budget; a retired device stops warning), an unknown path, `/` focusing the search box, a page's detail over the tab it came from, and back.
 */
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { FakeServer, HOUR, MINUTE, NOW, page, pageId, textOf, visit } from './test/fakeServer.ts';
import { buttonNamed, open, press, testHost } from './test/helpers.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function settled(): Promise<void> {
  for (let i = 0; i < 8; i++) await tick();
}

const line = (root: HTMLElement) =>
  [...root.querySelectorAll('.status-line > span')].map((node) => [node.textContent, node.className]);
const DAY = 24 * HOUR;

describe('returning to the diary', () => {
  it('refreshes the local day and the header when the diary is visible again', async () => {
    const fake = new FakeServer();
    let now = NOW;
    const root = await open(fake, '/day/2026-10-09', { ...testHost(), now: () => now });
    expect(buttonNamed(root, '后一天').disabled).toBe(true);
    const before = fake.calls.length;
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(fake.calls).toHaveLength(before);
    now += DAY;
    vi.stubGlobal('scrollY', 128);
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(buttonNamed(root, '后一天').disabled).toBe(false);
    expect(document.documentElement.scrollTop).toBe(128);
    expect(buttonNamed(root, '今天').disabled).toBe(false);
    expect(fake.calls.length).toBeGreaterThan(before);
  });

  it('leaves a field in hand alone and refreshes after a few minutes on return', async () => {
    const fake = new FakeServer();
    let now = NOW;
    fake.pages = [page('a', { site: 'docs.example.org', title: '合成页面' })];
    fake.visits = [visit('a', [['09:20', '09:55']], { site: 'docs.example.org', title: '合成页面' })];
    const root = await open(fake, '/', { ...testHost(), now: () => now });
    const field = root.querySelector('input');
    if (!field) throw new Error('missing search');
    const before = fake.calls.length;
    field.focus();
    now += 6 * MINUTE;
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(fake.calls).toHaveLength(before);
    field.blur();
    document.dispatchEvent(new Event('visibilitychange'));
    await settled();
    expect(fake.calls.length).toBeGreaterThan(before);
  });
});

describe('the shell', () => {
  it("has the 阅读 suite's bar, the quiet status line, and answers an unknown path", async () => {
    const root = await open(new FakeServer(), '/nowhere');
    const switcher = root.querySelector('.pc-appbar .pc-switcher-button');
    expect(switcher?.getAttribute('aria-label')).toBe('阅读，切换应用');
    expect(root.querySelector('.pc-appbar-end .status-line')).not.toBeNull();
    const tabs = [...root.querySelectorAll<HTMLAnchorElement>('.pc-tabs a')];
    expect(tabs.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['每日简报', 'https://news.localhost/#/'],
      ['书架', 'https://books.localhost/'],
      ['网页监视', 'https://watch.localhost/'],
      ['浏览记录', '/'],
      ['查找', '/search'],
    ]);
    expect(root.querySelector('.pc-tabs a[aria-current]')).toBeNull();
    expect(line(root)).toEqual([
      ['最近连接 3 分钟前', ''],
      ['Dropbox 已备份', ''],
    ]);
    expect(root.textContent).toContain('找不到这个页面');
    expect(document.title).toBe('阅读');
  });

  it('names the browser tab after the page, its tab and the suite', async () => {
    await open(new FakeServer(), '/settings');
    expect(document.title).toBe('设置 · 浏览记录 · 阅读');
  });

  it('says in the warning color what stopped: a device, the backup, the storage', async () => {
    const fake = new FakeServer();
    fake.status = {
      devices: [
        {
          $typeName: 'recall.ui.v1.DeviceStatus',
          deviceId: 'a',
          label: 'MacBook',
          extensionVersion: '1',
          lastHeartbeatTime: timestampFromMs(NOW - 2 * DAY),
          queuedCount: 0,
          lastErrorCode: '',
          stale: true,
          mobile: false,
          clockSkewSeconds: 0,
        },
        // Retired long ago: no longer watched.
        {
          $typeName: 'recall.ui.v1.DeviceStatus',
          deviceId: 'b',
          label: 'Old',
          extensionVersion: '1',
          lastHeartbeatTime: timestampFromMs(NOW - 40 * DAY),
          queuedCount: 0,
          lastErrorCode: '',
          stale: true,
          mobile: false,
          clockSkewSeconds: 0,
        },
      ],
      // A feed consumer far behind is 设置's business only.
      archiveConsumers: [
        {
          $typeName: 'recall.ui.v1.ArchiveConsumer',
          consumer: 'nas',
          syncedSeq: 1,
          lastPullTime: timestampFromMs(NOW - 3 * DAY),
          behindCount: 50,
          oldestUnsyncedTime: timestampFromMs(NOW - 3 * DAY),
          stale: true,
        },
      ],
      storageUsedMib: 850,
    };
    fake.backup.connected = false;
    const root = await open(fake, '/');
    expect(line(root)).toEqual([
      ['MacBook 2 天没有连接', 'problem'],
      ['Dropbox 备份未连接', 'problem'],
      ['存储接近上限', 'problem'],
    ]);
  });

  it('tells changes waiting for the next hourly backup from a backup a day behind, counted from the connection', async () => {
    const fake = new FakeServer();
    Object.assign(fake.backup, { pendingCount: 12, oldestPendingTime: timestampFromMs(NOW - 20 * MINUTE) });
    expect(line(await open(fake, '/')).slice(1)).toEqual([['Dropbox 待备份 12 条', '']]);
    Object.assign(fake.backup, { pendingCount: 500, oldestPendingTime: timestampFromMs(NOW - 2 * DAY) });
    expect(line(await open(fake, '/')).slice(1)).toEqual([['Dropbox 落后 500+ 条', 'problem']]);
    // Connected an hour ago to a store whose changes are older: its first upload is no lag.
    Object.assign(fake.backup, { connectTime: timestampFromMs(NOW - HOUR) });
    expect(line(await open(fake, '/')).slice(1)).toEqual([['Dropbox 待备份 500+ 条', '']]);
  });

  it('before the first device connection, says so quietly', async () => {
    const fake = new FakeServer();
    fake.status = { devices: [] };
    const root = await open(fake, '/settings');
    expect(line(root)).toEqual([
      ['还没有设备连接', ''],
      ['Dropbox 已备份', ''],
    ]);
  });

  it('keeps the focus on a tab chosen by keyboard: the tabs are only marked, never drawn again', async () => {
    const root = await open(new FakeServer(), '/');
    const settings = root.querySelector<HTMLAnchorElement>('.pc-subtabs a[href="/settings"]');
    if (settings === null) throw new Error('no tab');
    settings.focus();
    settings.click();
    await settled();
    expect(settings.isConnected).toBe(true);
    expect(document.activeElement).toBe(settings);
    expect(settings.getAttribute('aria-current')).toBe('page');
    expect(root.querySelectorAll('.pc-subtabs a[aria-current]').length).toBe(1);
  });

  it('focuses the search box with / from anywhere, but not while typing', async () => {
    const root = await open(new FakeServer(), '/settings');
    const field = root.querySelector<HTMLInputElement>('.denylist input');
    field?.focus();
    press('/');
    await settled();
    expect(window.location.pathname).toBe('/settings');
    field?.blur();
    press('/');
    await settled();
    expect(window.location.pathname).toBe('/search');
    expect(document.activeElement?.id).toBe('q');
  });

  it('opens a page’s detail over the tab it came from, and goes back', async () => {
    const fake = new FakeServer();
    const read = page('a');
    fake.addText(read, textOf('a', '一段读过的正文'));
    fake.pages = [read];
    let root = await open(fake, '/settings');
    root.querySelector<HTMLAnchorElement>('.pc-tabs a[href="/search"]')?.click();
    await settled();
    root.querySelector<HTMLAnchorElement>('a.result-link')?.click();
    await settled();
    expect(window.location.pathname).toBe(`/pages/${pageId('a')}`);
    expect(root.querySelector('.pc-tabs a[aria-current]')?.textContent).toBe('查找');
    window.history.back();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await settled();
    expect(window.location.pathname).toBe('/search');
    expect(root.querySelector('.pc-tabs a[aria-current]')?.textContent).toBe('查找');
    // A link opened afresh: 查找 when it carries a query, else 浏览记录.
    root = await open(fake, `/pages/${pageId('a')}?q=x`);
    expect(root.querySelector('.pc-tabs a[aria-current]')?.textContent).toBe('查找');
    root = await open(fake, `/pages/${pageId('a')}`);
    expect(root.querySelector('.pc-tabs a[aria-current]')?.textContent).toBe('浏览记录');
  });
});
