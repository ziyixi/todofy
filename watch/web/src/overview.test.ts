/** The first screen and its windows (views/overview.ts, views/windows.ts) over the fake owner API. Synthetic pages only. */
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { ActivitySchema, ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import { Change_State, Change_SuppressionReason } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, Watch_NotifyPolicy, Watch_PauseReason, Watch_State } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { historyOf } from './activity.ts';
import { button, change, FakeServer, mount, NOW, settle, until, watch } from './test/fakeServer.ts';
import { readingCells } from './views/windows.ts';

const HOUR = 3_600_000;
const HOURS = 29 * 24 + 1;
const last = (value: number) => Array.from({ length: HOURS }, (_, hour) => (hour === HOURS - 1 ? value : 0));

const hour = (hoursAgo: number, counts: object) => ({ hourOffset: HOURS - 1 - hoursAgo, ...counts });

// A day of another year than today's is written with its year.
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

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

it('closes a detail on browser Back without leaving Watch or reloading the overview', async () => {
  window.history.replaceState(null, '', '/status');
  window.history.pushState(null, '', '/');
  const root = await mount(server(), '/');
  const overview = root.querySelector('.overview');
  root.querySelectorAll<HTMLButtonElement>('button.pc-step')[1]?.click();
  expect(dialogs()).toHaveLength(1);
  window.history.back();
  await until(() => dialogs().length === 0);
  expect(window.location.pathname).toBe('/');
  expect(root.querySelector('.overview')).toBe(overview);
});

it('keeps Undo inside the change window and removes the ignored line when pressed', async () => {
  const fake = server();
  const root = await mount(fake, '/');
  press(mark(root, 'Watch kettle 10/1'));
  const dialog = dialogs()[0]!;
  await until(() => dialog.querySelectorAll('article.change').length === 2);
  // jsdom has no popover API. Supply the same top-layer hooks as the shared UI package's contract test.
  const toast = document.getElementById('toast')!;
  const layers: string[] = [];
  Object.assign(toast, { showPopover: () => layers.push('show'), hidePopover: () => layers.push('hide') });
  button(dialog, '忽略这一行').click();
  await until(() => document.getElementById('toast')?.textContent?.includes('撤销') === true);
  const undo = button(dialog, '撤销');
  expect(undo.closest('dialog')).toBe(dialog);
  expect(layers).toEqual(['show']);
  undo.click();
  await until(() => fake.mutations().filter((item) => item.method === 'PATCH').length === 2);
  await until(() => (fake.watches.get('watches/kettle')?.normalize?.ignoredLines ?? ['x']).length === 0);
  dialog.close();
  expect(document.getElementById('toast')).not.toBeNull();
});

it.each([0, 1])('counts automatic pauses and keeps manual pauses separate with %i broken pages', async (broken) => {
  const fake = new FakeServer([
    watch('live'),
    watch('manual', { state: Watch_State.PAUSED }),
    watch('expired', {
      state: Watch_State.PAUSED,
      pauseReason: Watch_PauseReason.BROKEN_TOO_LONG,
      health: { lastFailure: FailureReason.TIMEOUT },
    }),
    ...(broken ? [watch('broken', { state: Watch_State.BROKEN })] : []),
  ]);
  const root = await mount(fake, '/');
  const facts = root.querySelector('.pc-facts')?.textContent;
  expect(facts).toContain('暂停 2 个');
  expect(facts).toContain('打不开 ' + String(broken + 1) + ' 个');
  const step = root.querySelectorAll<HTMLElement>('.pc-step')[1]!;
  expect(step.dataset.state).toBe('warn');
  expect(step.textContent).toContain('1 个太久打不开，已停');
  step.click();
  expect(dialogs()[0]?.textContent).toContain('Watch expired');
  expect(dialogs()[0]?.textContent).not.toContain('Watch manual');
  dialogs()[0]?.close();
});

it('explains a page that was automatically stopped even when no watch is running', async () => {
  const fake = new FakeServer([
    watch('expired', {
      state: Watch_State.PAUSED,
      pauseReason: Watch_PauseReason.BROKEN_TOO_LONG,
      health: { lastFailure: FailureReason.TIMEOUT },
    }),
  ]);
  const root = await mount(fake, '/');
  const step = root.querySelectorAll<HTMLElement>('.pc-step')[1];
  expect(step?.textContent).toContain('1 个太久打不开，已停');
  expect(step?.textContent).not.toContain('0 / 0 正常');
});

it('says in one screen what is watched, what changed and what could not be read', async () => {
  const fake = server();
  const root = await mount(fake, '/');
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
    '3 个交给自动化',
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

it('says how many of the watched pages are told about, and that the others keep to themselves', async () => {
  const told = async (...watches: ReturnType<typeof watch>[]) => {
    const steps = (await mount(new FakeServer(watches), '/')).querySelectorAll<HTMLElement>('.pc-step');
    return [...steps].at(-1)?.querySelector('span')?.textContent;
  };
  const quiet = watch('quiet', { notifyPolicy: Watch_NotifyPolicy.NONE });
  expect(await told(watch('a', { notifyPolicy: Watch_NotifyPolicy.DIGEST }), quiet)).toBe('1 个交给自动化');
  expect(await told(quiet, watch('b', { state: Watch_State.PAUSED }))).toBe('都只记在这里');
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

it('a change of a window that was left before it showed them stays unread', async () => {
  const fake = server();
  const root = await mount(fake, '/');
  let answer: () => void = () => undefined;
  const slow = new Promise<void>((resolve) => {
    answer = resolve;
  });
  fake.slow = (path) => (path.startsWith('/api/v1/watches/kettle/changes?') ? slow : Promise.resolve());
  press(mark(root, 'Watch kettle 10/1'));
  dialogs()[0]?.close();
  answer();
  await settle();
  await settle();
  expect(fake.calls.at(-1)?.path).toContain('/watches/kettle/changes?');
  expect(fake.mutations()).toHaveLength(0);
});

it('a change from before the days of the chart opens with no day lit and no way to another day', async () => {
  const fake = server();
  const old = { watchDisplayName: 'Watch news', detectTime: timestampFromMs(NOW - 60 * 24 * HOUR) };
  fake.changes.unshift(change('news', '0mvg000000000000', { state: Change_State.ACKNOWLEDGED, ...old }));
  if (fake.activity === null) throw new Error('no activity');
  const watches = [{ watch: 'watches/news', hours: [hour(27 * 24, { confirmedChangeCount: 3 })] }];
  fake.activity.watches = create(ActivitySchema, { watches }).watches;
  const root = await mount(fake, '/');
  root.querySelector<HTMLButtonElement>('.pc-panel[aria-label="最近的变化"] .pc-chart-rows button')?.click();
  const [window] = dialogs();
  expect(window?.querySelectorAll('article.change')).toHaveLength(1);
  expect(window?.textContent).not.toContain('这天一共');
  expect(window?.querySelectorAll('[data-dim]')).toHaveLength(0);
});

it('a day of repeats shows the noise they repeat, and only a day without it says it was cleared', async () => {
  const fake = server();
  fake.changes.push(
    change('news', '0mvg000000000004', {
      state: Change_State.SUPPRESSED,
      suppressionReason: Change_SuppressionReason.SELF_CHANGING,
      detectTime: timestampFromMs(NOW - 42 * HOUR),
      resolveTime: timestampFromMs(NOW - 26 * HOUR),
      repeatCount: 5,
    }),
  );
  fake.changes.splice(2, 1);
  if (fake.activity === null) throw new Error('no activity');
  const hours = [hour(26, { suppressedChangeCount: 5 }), hour(100, { suppressedChangeCount: 2 })];
  fake.activity.watches = create(ActivitySchema, { watches: [{ watch: 'watches/news', hours }] }).watches;
  const root = await mount(fake, '/watches');
  press(mark(root.querySelector('[data-watch="news"]') ?? root, '9/30'));
  const [window] = dialogs();
  if (window === undefined) throw new Error('no window');
  await until(() => window.querySelectorAll('article.change').length === 1);
  expect(window.textContent).toMatch(/这天的都是 09-29 .+ 那处噪声的重复/);
  expect(window.textContent).toContain('一天内又动了 5 次');
  expect(window.textContent).not.toContain('已经清掉了');
  press(mark(window, '9/27'));
  await until(() => (window.textContent ?? '').includes('这天的变化已经清掉了'));
});

it('a day on which a page was not looked at has no reading', () => {
  const day = 24 * HOUR;
  const history = historyOf(
    create(ActivitySchema, {
      startTime: timestampFromMs(NOW - 29 * day),
      recordStartTime: timestampFromMs(NOW - 20 * day),
      watches: [{ watch: 'watches/forum', hours: [hour(6 * 24, { failedCheckCount: 2, brokenCheckCount: 2 })] }],
      reads: [{ method: ReadActivity_Method.DIRECT, checkCounts: last(1) }],
    }),
    NOW,
  );
  const health = { lastCheckTime: timestampFromMs(NOW - 6 * day), lastFailure: FailureReason.CHALLENGE_PAGE };
  const states = (more: object) =>
    readingCells(history, watch('forum', { createTime: timestampFromMs(NOW - 9 * day), health, ...more }))
      .slice(-11)
      .map(({ state }) => state);
  const [none, ok] = ['unknown', 'ok'];
  expect(states({})).toEqual([none, ok, ok, ok, 'danger', ok, ok, ok, ok, ok, ok]);
  const paused = { state: Watch_State.PAUSED };
  expect(states(paused)).toEqual([none, ok, ok, ok, 'danger', none, none, none, none, none, none]);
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
