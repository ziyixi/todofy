/**
 * A watch's page while things change under it, against the fake owner API: its settings show the interval the Worker
 * uses, what is typed there stays while another button is used, every save is its own request, an action refused
 * because the watch changed elsewhere loads the latest, the change lists reach past their first page, and 立即检查 shows
 * what the check found by itself. Synthetic data only.
 */
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import {
  FailureReason,
  Watch_Fetcher,
  WatchHealth_Outcome,
  WatchHealthSchema,
} from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { draftOf } from './settings.ts';
import { button, buttons, change, FakeServer, mount, NOW, settle, until, watch } from './test/fakeServer.ts';

const text = (root: ParentNode) => root.textContent ?? '';

function field(root: ParentNode, selector: string): HTMLInputElement {
  const found = root.querySelector<HTMLInputElement>(selector);
  if (found === null) throw new Error(`no field ${selector}`);
  return found;
}

const NAME = 'input[name="displayName"]';

function type(root: ParentNode, selector: string, value: string): void {
  const input = field(root, selector);
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

async function openWatch(server: FakeServer): Promise<HTMLElement> {
  const root = await mount(server, '/watches/kettle');
  await until(() => buttons(root, '保存设置').length === 1);
  return root;
}

const stored = (server: FakeServer) => server.existing('watches/kettle');

/** Another browser saves the watch: its etag moves on. */
const changedElsewhere = (server: FakeServer, displayName: string) => server.write({ ...stored(server), displayName });

describe('the settings', () => {
  it('show the interval the Worker uses when none is stored', () => {
    expect(draftOf(watch('kettle')).interval).toBe(360);
    expect(draftOf(watch('kettle', { fetcher: Watch_Fetcher.BROWSER })).interval).toBe(1440);
    expect(draftOf(watch('kettle', { fetcher: Watch_Fetcher.BROWSER, checkIntervalMinutes: 720 })).interval).toBe(720);
  });

  it('keep what is typed while another button is used, and save it then', async () => {
    const server = new FakeServer([watch('kettle', { normalize: { ignoredLines: ['Visitors 121'] } })]);
    const root = await openWatch(server);
    type(root, NAME, '合成：水壶');
    button(root, '暂停').click();
    await until(() => buttons(root, '恢复').length === 1);
    expect(field(root, NAME).value).toBe('合成：水壶');
    button(root, '取消忽略').click();
    await until(() => root.querySelectorAll('ul.ignored li').length === 0);
    expect(field(root, NAME).value).toBe('合成：水壶');
    button(root, '保存设置').click();
    await until(() => stored(server).displayName === '合成：水壶');
    await until(() => text(root.querySelector('h1') ?? root) === '合成：水壶');
  });

  it('changed elsewhere meanwhile are never written over: the save is refused and the latest is shown', async () => {
    const server = new FakeServer([watch('kettle')]);
    const root = await openWatch(server);
    type(root, NAME, 'typed here');
    changedElsewhere(server, 'saved elsewhere');
    button(root, '暂停').click();
    await until(() => text(root.querySelector('h1') ?? root) === 'saved elsewhere');
    expect(field(root, NAME).value).toBe('typed here');
    button(root, '保存设置').click();
    await until(() => field(root, NAME).value === 'saved elsewhere');
    expect(stored(server).displayName).toBe('saved elsewhere');
    expect(text(document.body)).toContain('这个监视已在别处修改');
  });

  it('are another request every time they are saved', async () => {
    const server = new FakeServer([watch('kettle')]);
    const root = await openWatch(server);
    server.install();
    changedElsewhere(server, 'saved elsewhere');
    button(root, '保存设置').click();
    await until(() => field(root, NAME).value === 'saved elsewhere');
    type(root, NAME, 'typed here');
    button(root, '保存设置').click();
    await until(() => stored(server).displayName === 'typed here');
    const ids = server.mutations().map((call) => new URLSearchParams(call.path.split('?')[1]).get('request_id'));
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });
});

describe('the lists of changes', () => {
  const changes = (count: number, state: Change_State) =>
    Array.from({ length: count }, (_, index) =>
      change('kettle', `0mvg${String(index).padStart(12, '0')}`, { state, summary: `change ${String(index)}` }),
    );

  it("go on past the first page, on the watch's page", async () => {
    const root = await openWatch(new FakeServer([watch('kettle')], changes(55, Change_State.ACKNOWLEDGED)));
    await until(() => root.querySelectorAll('article.change').length === 50);
    button(root, '更多').click();
    await until(() => root.querySelectorAll('article.change').length === 55);
    expect(buttons(root, '更多')).toHaveLength(0);
    expect([...root.querySelectorAll('article.change .summary')].slice(-1).map(text)).toEqual(['change 54']);
  });

  it('go on past the first page among what was filtered out', async () => {
    const server = new FakeServer([watch('kettle')], changes(23, Change_State.SUPPRESSED));
    const root = await mount(server, '/?range=7d&show=noise');
    expect(root.querySelectorAll('.pc-record')).toHaveLength(20);
    button(root, '更多').click();
    await until(() => root.querySelectorAll('.pc-record').length === 23);
    expect(buttons(root, '更多')).toHaveLength(0);
  });

  it('are read again once an ignored line was taken back with 撤销', async () => {
    const lines = changes(1, Change_State.SUPPRESSED);
    const root = await openWatch(new FakeServer([watch('kettle')], lines));
    await until(() => buttons(root, '忽略这一行').length === 2);
    button(root, '忽略这一行').click();
    await until(() => root.querySelectorAll('ul.diff button[aria-label^="取消忽略"]').length === 1);
    button(document.getElementById('toast') ?? document.body, '撤销').click();
    await until(() => buttons(root, '忽略这一行').length === 2);
    expect(root.querySelectorAll('ul.ignored li')).toHaveLength(0);
  });
});

describe('立即检查', () => {
  const at = (ms: number) => timestampFromMs(NOW + ms);

  /** The page's waiting, step by step: `waits` are the times it asked for, `next()` ends the one it is in. */
  function steps() {
    const waits: number[] = [];
    let end: () => void = () => undefined;
    const wait = (ms: number) => {
      waits.push(ms);
      return new Promise<void>((resolve) => {
        end = resolve;
      });
    };
    const next = async (times = 1) => {
      for (let i = 0; i < times; i += 1) {
        const before = waits.length;
        end();
        await until(() => waits.length > before);
      }
    };
    return { waits, wait, next, last: () => end() };
  }

  /** What the Worker stores about the watch's checks, as if it had just run one. */
  const health = (server: FakeServer, init: MessageInitShape<typeof WatchHealthSchema>) =>
    server.write({ ...stored(server), health: create(WatchHealthSchema, init) });
  const reads = (server: FakeServer) =>
    server.calls.filter(({ method, path }) => method === 'GET' && path.split('?')[0] === '/api/v1/watches/kettle')
      .length;

  const due = { lastCheckTime: at(-3_600_000), nextCheckTime: at(0), lastOutcome: WatchHealth_Outcome.UNCHANGED };
  const done = {
    lastCheckTime: at(0),
    nextCheckTime: at(3_600_000),
    lastOutcome: WatchHealth_Outcome.FAILED,
    lastFailure: FailureReason.TIMEOUT,
  };

  it("shows what the check found on the watch's page by itself", async () => {
    const server = new FakeServer([watch('kettle', { health: create(WatchHealthSchema, due) })]);
    const time = steps();
    const root = await mount(server, '/watches/kettle', time.wait);
    await until(() => buttons(root, '保存设置').length === 1);
    type(root, NAME, 'typed here');
    button(root, '立即检查').click();
    await until(() => buttons(root, '正在检查…').length === 1);
    expect(button(root, '正在检查…').disabled).toBe(true);
    await time.next(2);
    expect(time.waits).toEqual([3_000, 3_000, 3_000]);
    expect(text(root)).not.toContain('网页太慢');
    health(server, done);
    time.last();
    await until(() => text(root).includes('网页太慢') && buttons(root, '立即检查').length === 1);
    expect(field(root, NAME).value).toBe('typed here');
    expect(time.waits).toHaveLength(3);
  });

  it('shows it in the list too, and reads nothing until the check may start', async () => {
    const later = { ...due, nextCheckTime: at(12 * 60_000) };
    const server = new FakeServer([watch('kettle', { health: create(WatchHealthSchema, later) }), watch('news')]);
    const time = steps();
    const root = await mount(server, '/watches', time.wait);
    button(root.querySelector('[data-watch="kettle"]') ?? root, '立即检查').click();
    await until(() => buttons(root, '已安排检查').length === 1);
    expect(text(document.getElementById('toast') ?? document.body)).toContain('12 分钟后检查');
    expect(buttons(root, '立即检查')).toHaveLength(1);
    expect(time.waits).toEqual([12 * 60_000]);
    health(server, done);
    time.last();
    await until(() => text(root).includes('网页太慢') && buttons(root, '立即检查').length === 2);
  });

  it('follows a change through the second read that confirms it', async () => {
    const server = new FakeServer([watch('kettle', { health: create(WatchHealthSchema, due) })]);
    const time = steps();
    const root = await mount(server, '/watches/kettle', time.wait);
    button(root, '立即检查').click();
    await until(() => time.waits.length === 1);
    health(server, { lastCheckTime: at(0), nextCheckTime: at(60_000), pendingConfirmation: true });
    await time.next();
    await until(() => text(root).includes('再打开一次确认') && buttons(root, '已安排检查').length === 1);
    expect(time.waits).toEqual([3_000, 60_000]);
    health(server, { ...done, lastCheckTime: at(60_000) });
    time.last();
    await until(() => !text(root).includes('再打开一次确认') && buttons(root, '立即检查').length === 1);
  });

  it('stops after two minutes without a result, and at once when the page is left', async () => {
    const server = new FakeServer([watch('kettle', { health: create(WatchHealthSchema, due) })]);
    const time = steps();
    const root = await mount(server, '/watches/kettle', time.wait);
    button(root, '立即检查').click();
    await until(() => time.waits.length === 1);
    await time.next(39);
    time.last();
    await until(() => buttons(root, '立即检查').length === 1);
    expect(time.waits).toHaveLength(40);

    button(root, '立即检查').click();
    await until(() => time.waits.length === 41);
    root.replaceChildren();
    const before = reads(server);
    expect(before).toBeGreaterThan(40);
    time.last();
    await settle();
    await settle();
    expect(reads(server)).toBe(before);
  });

  it("shows a new watch's first check by itself", async () => {
    const server = new FakeServer([
      watch('kettle', { health: create(WatchHealthSchema, { nextCheckTime: at(60_000) }) }),
    ]);
    const time = steps();
    const root = await mount(server, '/watches/kettle', time.wait);
    await until(() => buttons(root, '已安排检查').length === 1);
    expect(text(root)).toContain('尚未检查');
    health(server, done);
    time.last();
    await until(() => text(root).includes('网页太慢') && !text(root).includes('尚未检查'));
  });
});

describe('the buttons of a watch', () => {
  /** Answers to that action wait until the test lets them go. */
  function held(server: FakeServer, action: string): () => void {
    let go: () => void = () => undefined;
    const answer = new Promise<void>((resolve) => {
      go = resolve;
    });
    server.slow = (path) => (path.split('?')[0]?.endsWith(action) === true ? answer : Promise.resolve());
    return go;
  }

  it('wait together while one of them is at work, so a second press is not sent', async () => {
    const server = new FakeServer([watch('kettle')]);
    const root = await openWatch(server);
    const go = held(server, ':pause');
    button(root, '暂停').click();
    for (const label of ['暂停', '立即检查', '删除']) expect(button(root, label).disabled).toBe(true);
    button(root, '暂停').click();
    go();
    await until(() => buttons(root, '恢复').length === 1);
    expect(button(root, '删除').disabled).toBe(false);
    expect(server.mutations(':pause')).toHaveLength(1);
    expect(text(document.body)).not.toContain('这个监视已在别处修改');
  });

  it('wait after 删除 is confirmed, and come back when it fails', async () => {
    const server = new FakeServer([watch('kettle')]);
    const root = await openWatch(server);
    server.watches.delete('watches/kettle');
    const go = held(server, '/watches/kettle');
    button(root, '删除').click();
    await until(() => button(root, '删除').disabled);
    expect(button(root, '暂停').disabled).toBe(true);
    go();
    await until(() => !button(root, '删除').disabled && !button(root, '暂停').disabled);
    expect(server.mutations('/watches/kettle')).toHaveLength(1);
  });
});
