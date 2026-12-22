/** The first screen and its windows (views/overview.ts, views/windows.ts) over the fake owner API. Synthetic pages only. */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { ActivitySchema, ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Change_State, Change_SuppressionReason } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { expect, it } from 'vitest';
import { button, change, FakeServer, mount, NOW, until, watch } from './test/fakeServer.ts';

const HOUR = 3_600_000;
const HOURS = 29 * 24 + 1;
const last = (value: number) => Array.from({ length: HOURS }, (_, hour) => (hour === HOURS - 1 ? value : 0));

function server(): FakeServer {
  const fake = new FakeServer(
    [
      watch('kettle'),
      watch('news'),
      watch('rates', {
        state: Watch_State.BROKEN,
        health: { lastFailure: FailureReason.TIMEOUT, lastCheckTime: timestampFromMs(NOW) },
      }),
    ],
    [
      change('kettle', '0mvg000000000003'),
      change('kettle', '0mvg000000000002', {
        state: Change_State.SUPPRESSED,
        suppressionReason: Change_SuppressionReason.BELOW_THRESHOLD,
      }),
      change('news', '0mvg000000000001', {
        state: Change_State.ACKNOWLEDGED,
        detectTime: timestampFromMs(NOW - 26 * HOUR),
      }),
    ],
  );
  const hour = (hoursAgo: number, counts: object) => ({ hourOffset: HOURS - 1 - hoursAgo, ...counts });
  fake.activity = create(ActivitySchema, {
    name: 'activity',
    startTime: timestampFromMs(NOW - 29 * 24 * HOUR),
    recordStartTime: timestampFromMs(NOW - 2 * HOUR),
    watches: [
      { watch: 'watches/kettle', hours: [hour(0, { confirmedChangeCount: 1, suppressedChangeCount: 1 })] },
      { watch: 'watches/news', hours: [hour(26, { confirmedChangeCount: 1 }), hour(100, { confirmedChangeCount: 2 })] },
      { watch: 'watches/rates', hours: [hour(1, { failedCheckCount: 3, brokenCheckCount: 1 })] },
    ],
    reads: [
      {
        method: ReadActivity_Method.DIRECT,
        checkCounts: last(12),
        failedCheckCounts: last(3),
        answerCounts: last(9),
        answerDurationMs: last(3_600),
      },
      { method: ReadActivity_Method.BROWSER, checkCounts: last(0) },
      { method: ReadActivity_Method.API, checkCounts: last(0) },
    ],
  });
  return fake;
}

const dialogs = () => [...document.querySelectorAll('dialog')];
const mark = (scope: ParentNode, name: string) => {
  const found = [...scope.querySelectorAll('[role="button"]')].find((each) =>
    (each.getAttribute('aria-label') ?? '').startsWith(name),
  );
  if (found === undefined) throw new Error(`no mark ${name}`);
  return found;
};
const press = (element: Element) => element.dispatchEvent(new MouseEvent('click', { bubbles: true }));

it('says in one screen what is watched, what changed and what could not be read', async () => {
  const root = await mount(server(), '/');
  const facts = root.querySelector('.pc-facts')?.textContent ?? '';
  expect(facts).toContain('在盯 3 个页面');
  expect(facts).toContain('今天检查 12 次');
  expect(facts).toContain('今天有变化 1 处');
  expect(facts).toContain('打不开 1 个');
  const steps = [...root.querySelectorAll<HTMLElement>('.pc-step')];
  expect(steps.map((step) => step.querySelector('span')?.textContent)).toEqual([
    '每 6 小时',
    '2 / 3 正常',
    '今天 2 处不同',
    '1 处是噪声',
    '1 处，写进 Tasks',
  ]);
  expect(steps[1]?.dataset.state).toBe('warn');
  expect([...root.querySelectorAll('.pc-panel-title')].map((title) => title.textContent)).toEqual([
    '谁在什么时候变过',
    '最近的变化',
    '每天的变化',
    '读取要多久',
  ]);
  expect(root.querySelector('.overview')?.textContent).toContain('0.4 秒');
  // Read or not, the latest changes; only the unread one is marked.
  expect(root.querySelectorAll('.overview .unread')).toHaveLength(1);
});

it('opens a page on the day picked, in one window that a pick inside changes', async () => {
  const fake = server();
  const root = await mount(fake, '/');
  press(mark(root, 'Watch kettle 10/1'));
  expect(dialogs()).toHaveLength(1);
  const [window] = dialogs();
  if (window === undefined) throw new Error('no window');
  await until(() => window.querySelectorAll('article.change').length === 2);
  expect(window.querySelector('h2')?.textContent).toBe('Watch kettle');
  expect(window.textContent).toContain('10/1 的变化');
  expect(window.textContent).toContain('变化太小');
  // Another day, in the same window: nothing happened.
  press(mark(window, '9/28'));
  await until(() => (window.textContent ?? '').includes('这天没有变化'));
  expect(dialogs()).toHaveLength(1);
  expect(window.textContent).toContain('9/28 的变化');
  // The browser's back leaves the page under it.
  globalThis.dispatchEvent(new PopStateEvent('popstate'));
  expect(dialogs()).toHaveLength(0);
});

it('a change shown in a window is read, and the latest changes say so', async () => {
  const fake = server();
  const root = await mount(fake, '/');
  root.querySelector<HTMLButtonElement>('.pc-panel[aria-label="最近的变化"] .pc-chart-rows button')?.click();
  const [window] = dialogs();
  if (window === undefined) throw new Error('no window');
  // One change, and the way to the rest of its day.
  expect(window.querySelectorAll('article.change')).toHaveLength(1);
  await until(() => root.querySelectorAll('.overview .unread').length === 0);
  expect(fake.mutations(':acknowledge')).toHaveLength(1);
  button(window, '这天一共 2 处').click();
  await until(() => window.querySelectorAll('article.change').length === 2);
  expect(dialogs()).toHaveLength(1);
});

it('a step opens what is behind it: the pages that cannot be read, and from one of them its window', async () => {
  const root = await mount(server(), '/');
  root.querySelectorAll<HTMLButtonElement>('button.pc-step')[1]?.click();
  const [window] = dialogs();
  if (window === undefined) throw new Error('no window');
  expect(window.textContent).toContain('从 10/1 开始记录');
  expect(window.textContent).toContain('网页太慢，没等到它打开完');
  window.querySelector<HTMLButtonElement>('ul.pc-chart-rows button')?.click();
  expect(dialogs()).toHaveLength(1);
  expect(window.querySelector('h2')?.textContent).toBe('Watch rates');
  await until(() => (window.textContent ?? '').includes('这天没有变化'));
});

it('a day over all pages, and one way of reading', async () => {
  const root = await mount(server(), '/');
  press(mark(root, '9/30'));
  let [window] = dialogs();
  expect(window?.textContent).toContain('1 处有变化，0 处被过滤');
  expect(window?.textContent).toContain('Watch news');
  window?.close();
  root.querySelector<HTMLButtonElement>('.pc-panel[aria-label="读取要多久"] button')?.click();
  [window] = dialogs();
  expect(window?.textContent).toContain('直接读取要多久');
  expect(window?.textContent).toContain('这样读取的 3 个页面');
});

it('leads to every change when the charts cannot be read, and that list stands without its chart', async () => {
  const fake = server();
  fake.activity = null;
  const root = await mount(fake, '/');
  expect(root.querySelector('.overview')).toBeNull();
  button(root, '看全部变化').click();
  await until(() => root.querySelectorAll('.pc-record').length === 2);
  expect(root.querySelector('.pc-panel[aria-label="每天的变化"]')).toBeNull();
  // A change still opens, on its page's own page.
  root.querySelector<HTMLButtonElement>('button.pc-record')?.click();
  await until(() => window.location.pathname === '/watches/kettle');
});

it('chooses the time of the changes over their chart', async () => {
  const root = await mount(server(), '/');
  button(root, '全部变化').click();
  await until(() => root.querySelector('.pc-range-note')?.textContent?.includes('处变化') === true);
  expect(window.location.search).toBe('?range=7d');
  expect(root.querySelector('.pc-range-note')?.textContent).toContain('4 处变化，1 处被过滤');
  // One column of the week: that day alone.
  press(mark(root, '9/30'));
  await until(() => root.querySelectorAll('.pc-record').length === 1);
  expect(window.location.search).toBe('?range=2026-09-30_2026-09-30');
  expect(root.querySelector('.pc-record')?.textContent).toContain('Watch news');
  button(root, '28 天').click();
  await until(() => root.querySelectorAll('.pc-record').length === 2);
  button(root, '回到图表').click();
  await until(() => root.querySelector('.overview') !== null);
});

it('gives each watch its days in the list, and a day opens its window', async () => {
  const root = await mount(server(), '/watches');
  const card = root.querySelector('[data-watch="kettle"]');
  if (card === null) throw new Error('no card');
  press(mark(card, '10/1'));
  const [window] = dialogs();
  expect(window?.querySelector('h2')?.textContent).toBe('Watch kettle');
  expect(window?.textContent).toContain('10/1 的变化');
});

it('counts the checks a day on the health page, and says what cannot be read without them too', async () => {
  const fake = server();
  let root = await mount(fake, '/status');
  expect(root.querySelector('.pc-panel[aria-label="每天检查多少次"]')?.textContent).toContain('从 10/1 开始记录');
  fake.activity = null;
  root = await mount(fake, '/status');
  expect(root.querySelector('.pc-panel[aria-label="每天检查多少次"]')).toBeNull();
  expect(root.querySelector('.pc-panel[aria-label="现在读不到的页面"]')?.textContent).toContain(
    '网页太慢，没等到它打开完',
  );
  root = await mount(fake, '/watches');
  expect(root.querySelectorAll('article.watch')).toHaveLength(3);
});
