/**
 * 总览 against the fake API (test/fakeServer.ts, the shared transcoder): its facts, its steps with a neighbour that is
 * silent or in trouble, its four charts, and the one window a pick opens, which the page's address names.
 */
import {
  Mode,
  ServiceStatus_AuthState,
  UnreadClassification_State,
  UnreadClassificationSchema,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { MailPlace } from '@ziyixi/proto/mailsort/ui/v2/overview_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs, timestampMs } from '@ziyixi/proto/protobuf/wkt';
import { mountApp, type Host } from './app.ts';
import { midnight } from './mail.ts';
import { FakeServer, mailSeries, NOW, settle } from './test/fakeServer.ts';

const host: Host = { now: () => NOW, confirm: () => Promise.resolve(true) };
const HOUR = 3_600_000;

async function open(server: FakeServer, path = '/overview'): Promise<HTMLElement> {
  server.install();
  window.history.replaceState(null, '', path);
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root, host);
  await settle();
  return root;
}

const texts = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll(selector)].map((node) => node.textContent);
const dialog = () => document.querySelector('dialog[open]');
const address = () => `${window.location.pathname}${window.location.search}`;

/** The mark or button whose name starts with `name`. */
function mark(name: string, root: ParentNode = document): Element {
  const found = [...root.querySelectorAll('[aria-label], button')].find((node) =>
    (node.getAttribute('aria-label') ?? node.textContent).startsWith(name),
  );
  if (found === undefined) throw new Error(`nothing is called ${name}`);
  return found;
}

async function press(name: string, root: ParentNode = document): Promise<void> {
  mark(name, root).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await settle();
}

/** Presses a stop of the paths, not one of its ribbons. */
async function pressStop(name: string, root: ParentNode): Promise<void> {
  const stop = [...root.querySelectorAll('.pc-chart-stop')].find((node) => node.textContent.startsWith(name));
  stop?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await settle();
}

describe('总览', () => {
  it('counts the day of the browser, with the neighbours’ counts of the same day', async () => {
    const server = new FakeServer();
    const root = await open(server);
    const asked = new URL(server.calls.find(({ path }) => path.startsWith('/api/v2/mail:'))?.path ?? '', 'https://a');
    expect(asked.searchParams.get('day_start_time')).toBe('2026-09-30T16:00:00Z');
    // The first of the 28 days, where the window behind a sender begins.
    expect(asked.searchParams.get('senders_start_time')).toBe('2026-09-03T16:00:00Z');
    // 2 + 3 + 5 came since local midnight, 2 more wait.
    expect(texts(root, '.pc-facts > span')).toEqual([
      '今天到信 12 封',
      '摘要 10 / 11',
      '成了任务 1 封',
      '送达 没有失败',
      '分拣 2 分钟前',
    ]);
    expect(texts(root, '.pc-step')).toEqual([
      '① 收取11 封',
      '② 解析11 封',
      '③ 摘要中位 6 秒',
      '④ 分拣2 封等下一批',
      '⑤ 归档8 封',
      '⑥ 日报今天 07:00',
    ]);
    expect(texts(root, '.pc-panel-title')).toEqual(['今天的信去了哪', '几点到信', '每天多少封', '谁写得最多']);
    expect(root.querySelectorAll('.pc-chart')).toHaveLength(4);
    expect(root.querySelector('main')?.classList.contains('wide')).toBe(true);
    expect(root.querySelector('h1')?.textContent).toBe('总览');
  });

  it('says so when a neighbour is silent, and does not call it nothing', async () => {
    const server = new FakeServer();
    server.summary.intake = undefined;
    server.summary.digest = undefined;
    server.statusFails = true;
    const root = await open(server);
    const steps = [...root.querySelectorAll('.pc-step')].map((step) => step.getAttribute('data-state'));
    expect(steps).toEqual(['unknown', 'unknown', 'unknown', 'ok', 'ok', 'unknown']);
    expect(texts(root, '.pc-facts > span')).toEqual(['今天到信 12 封', '分拣 2 分钟前']);
  });

  it('marks the step in trouble', async () => {
    const server = new FakeServer();
    Object.assign(server.summary.intake ?? {}, { parseFailedCount: 1, deliveryFailedCount: 2 });
    Object.assign(server.summary.digest ?? {}, { failedCount: 1, reportTime: timestampFromMs(NOW - 33 * HOUR) });
    server.status = { authState: ServiceStatus_AuthState.FAILED };
    const root = await open(server);
    expect(texts(root, '.pc-step[data-state="warn"]')).toEqual([
      '② 解析1 封没读出来',
      '③ 摘要1 封没写成',
      '⑥ 日报9/30 07:00',
    ]);
    expect(texts(root, '.pc-step[data-state="danger"]')).toEqual(['④ 分拣Gmail 授权失效']);
    expect(root.textContent).toContain('2 封没送到');
  });

  it('stands empty on a first day, and with sorting off', async () => {
    const server = new FakeServer();
    Object.assign(server.summary, {
      series: [],
      senders: [],
      waitingCount: 0,
      waitingTodayCount: 0,
      decideTime: undefined,
    });
    server.status = { effectiveMode: Mode.OFF };
    const root = await open(server);
    expect(texts(root, '.pc-empty-title')).toEqual(['近 7 天没有来信', '还没有来信']);
    expect(texts(root, '.pc-step[data-state="idle"]')).toEqual(['④ 分拣已关闭', '⑤ 归档今天还没有']);
  });

  it('opens on seven days before the day’s first letter', async () => {
    const server = new FakeServer();
    server.summary.series = [mailSeries('p2', MailPlace.ARCHIVED, { 30: 3 })];
    // Two of yesterday's still wait: no mail of today, and part of the seven days.
    server.summary.waitingTodayCount = 0;
    const root = await open(server);
    expect(root.querySelector('.pc-panel-title')?.textContent).toBe('近 7 天的信去了哪');
    expect(texts(root, '.pc-chart-stop').some((stop) => stop?.startsWith('等下一批'))).toBe(true);
    expect(texts(root, '.pc-facts > span')[0]).toBe('今天到信 0 封');
    expect(texts(root, '.pc-step')[3]).toBe('④ 分拣2 封等下一批');
    await press('今天', root);
    expect(texts(root, '.pc-empty-title')).toEqual(['今天还没有来信']);
  });

  it('names a batch of old unread mail as such, not as mail of today', async () => {
    const server = new FakeServer();
    Object.assign(server.summary, { waitingCount: 0, waitingTodayCount: 0 });
    server.unreadClassification = create(UnreadClassificationSchema, {
      name: 'unreadClassification',
      state: UnreadClassification_State.RUNNING,
      totalCount: 530,
      pendingCount: 519,
    });
    const root = await open(server);
    expect(texts(root, '.pc-facts > span')[0]).toBe('今天到信 10 封');
    expect(texts(root, '.pc-step')[3]).toBe('④ 分拣批量分级还剩 519 封');
    expect(texts(root, '.pc-chart-stop').some((stop) => stop?.startsWith('等下一批'))).toBe(false);
  });

  it('switches the paths between today and seven days', async () => {
    const root = await open(new FakeServer());
    await press('近 7 天', root);
    expect(root.querySelector('.pc-panel-title')?.textContent).toBe('近 7 天的信去了哪');
    expect(document.activeElement?.textContent).toBe('近 7 天');
    await pressStop('P2 两三天内看', root);
    expect(address()).toBe('/overview?tier=p2&days=7');
  });
});

describe('the window', () => {
  it('opens on a tier with its weeks, hours, senders and letters, and follows a pick inside', async () => {
    const server = new FakeServer();
    const root = await open(server);
    await pressStop('P2 两三天内看', root);
    expect(address()).toBe('/overview?tier=p2&day=2026-10-01');
    const window_ = dialog();
    if (window_ === null) throw new Error('no window');
    expect(window_.querySelector('.pc-dialog-title')?.textContent).toBe('P2 两三天内看 · 10/1');
    expect(texts(window_, 'h3')).toEqual(['几点到的', '谁写来的', '40 封信']);
    expect(texts(window_, '.letter-subject')).toEqual(['合成主题']);
    expect(window_.textContent).toContain('另有 39 封，内容在 14 天后清除。');
    const [asked] = server.inspected;
    expect(asked).toMatchObject({ label: 'labels/p2', place: MailPlace.UNSPECIFIED, sender: '', unlabeled: false });
    expect(timestampMs(asked?.startTime ?? timestampFromMs(0))).toBe(midnight(NOW));

    await press('Shop', window_);
    expect(document.querySelectorAll('dialog')).toHaveLength(1);
    expect(address()).toBe(`/overview?sender=${'a'.repeat(16)}&day=2026-10-01`);
    expect(window_.querySelector('.pc-dialog-title')?.textContent).toBe('Shop · 10/1');
    expect(texts(window_, 'h3')).toEqual(['几点到的', '分到哪一级', '40 封信']);

    await press('关闭', window_);
    expect(dialog()).toBeNull();
    expect(address()).toBe('/overview');
  });

  it('keeps the name of a sender on a day without its mail and after a failed read', async () => {
    const server = new FakeServer();
    const root = await open(server);
    const title = () => dialog()?.querySelector('.pc-dialog-title')?.textContent;
    await press('Shop', root);
    expect(title()).toBe('Shop · 最近 28 天');
    server.summary.senders = [];
    await press('9/29', dialog() ?? root);
    expect(title()).toBe('Shop · 9/29');
    server.inspectFails = true;
    await press('9/28', dialog() ?? root);
    expect(title()).toBe('Shop · 9/28');
  });

  it('calls a sender without a name so only when it knows that there is none', async () => {
    const server = new FakeServer();
    await open(server, `/overview?sender=${'b'.repeat(16)}`);
    expect(dialog()?.querySelector('.pc-dialog-title')?.textContent).toBe('名字已清除 · 最近 28 天');
    window.history.replaceState(null, '', '/labels');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await settle();
    await open(server, `/overview?sender=${'c'.repeat(16)}`);
    expect(dialog()?.querySelector('.pc-dialog-title')?.textContent).toBe('这个发件人 · 最近 28 天');
  });

  it('opens from an address, and goes when the page is left', async () => {
    const server = new FakeServer();
    await open(server, '/overview?tier=none&day=2026-10-01&hour=9');
    expect(dialog()?.querySelector('.pc-dialog-title')?.textContent).toBe('没有分级 · 10/1 9 点');
    expect(server.inspected[0]).toMatchObject({ label: '', unlabeled: true });
    window.history.replaceState(null, '', '/labels');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await settle();
    expect(dialog()).toBeNull();
    expect(address()).toBe('/labels');
  });

  it('says what failed in the same window', async () => {
    const server = new FakeServer();
    server.inspectFails = true;
    await open(server, '/overview?place=archived');
    expect(dialog()?.textContent).toContain('请求失败');
  });

  it('opens how mail is sorted from its step and from the mail that waits', async () => {
    const root = await open(new FakeServer());
    await press('④ 分拣', root);
    expect(dialog()?.textContent).toContain('最近 48 小时的 Inbox 未分类邮件');
    await press('关闭', dialog() ?? document);
    await pressStop('等下一批', root);
    expect(dialog()?.querySelector('.pc-dialog-title')?.textContent).toBe('分拣');
    expect(address()).toBe('/overview');
  });

  it.each([
    [
      { authState: ServiceStatus_AuthState.FAILED },
      'Gmail 授权失效，新邮件不会分拣：在本机运行 mint-token.mjs --scope modify',
      false,
    ],
    [
      { authState: ServiceStatus_AuthState.NOT_CONFIGURED },
      'Gmail 未授权，新邮件不会分拣：在本机运行 mint-token.mjs --scope modify',
      false,
    ],
    [{ effectiveMode: Mode.OFF }, '已关闭，新邮件不会分拣：在“分拣设置”里切换模式', false],
    [{ effectiveMode: Mode.SHADOW }, '影子：只判断和记录，不改 Gmail', true],
  ])('says first why mail is not sorted and what to do: %o', async (status, first, batches) => {
    const server = new FakeServer();
    server.status = status;
    const root = await open(server);
    // The step names the same trouble as the window behind it.
    expect(texts(root, '.pc-step')[3]).toBe(`④ 分拣${batches ? '2 封等下一批' : (first.split('，')[0] ?? '')}`);
    await press('④ 分拣', root);
    const window_ = dialog();
    expect(window_?.querySelector('.pc-detail')?.firstElementChild?.textContent).toBe(first);
    // Nothing is sorted, so there is no next batch to wait for.
    expect(window_?.textContent.includes('下批判断')).toBe(batches);
  });
});

describe('left open', () => {
  const shownAgain = async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
  };
  const asked = (server: FakeServer) => server.calls.filter(({ path }) => path.startsWith('/api/v2/mail:')).length;

  it('reads again when it is shown on the next day, with the window the address names', async () => {
    let now = NOW;
    const server = new FakeServer();
    server.install();
    window.history.replaceState(null, '', '/overview?place=archived');
    const root = document.createElement('div');
    document.body.append(root);
    await mountApp(root, { ...host, now: () => now });
    await settle();
    const first = dialog();
    const before = asked(server);
    await shownAgain();
    expect(asked(server)).toBe(before);

    now = NOW + 16 * HOUR;
    Object.assign(server.summary, { waitingTodayCount: 3 });
    await shownAgain();
    // Nothing of yesterday counts for today any more.
    expect(texts(root, '.pc-facts > span')[0]).toBe('今天到信 3 封');
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
    expect(dialog()).not.toBe(first);
    expect(address()).toBe('/overview?place=archived');

    // Another page of the app is not read again behind the owner's back.
    window.history.replaceState(null, '', '/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await settle();
    const after = server.calls.length;
    now += 16 * HOUR;
    await shownAgain();
    expect(server.calls).toHaveLength(after);
  });

  it('offers 重试 after a failed load, and reads the status with it', async () => {
    const server = new FakeServer();
    server.summaryFails = true;
    server.statusFails = true;
    const root = await open(server);
    expect(root.querySelector('.pc-empty')?.textContent).toContain('请求失败');
    server.summaryFails = false;
    server.statusFails = false;
    await press('重试', root);
    expect(texts(root, '.pc-facts > span')[0]).toBe('今天到信 12 封');
    expect(root.querySelector('.status-line')?.textContent).toContain('Gmail ✓');
  });
});
