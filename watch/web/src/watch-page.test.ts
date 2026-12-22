/**
 * A watch's page while things change under it, against the fake owner API: its settings show the interval the Worker
 * uses, what is typed there stays while another button is used, every save is its own request, an action refused
 * because the watch changed elsewhere loads the latest, and the change lists reach past their first page. Synthetic
 * data only.
 */
import { Change_State } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_Fetcher } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { draftOf } from './settings.ts';
import { button, buttons, change, FakeServer, mount, until, watch } from './test/fakeServer.ts';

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

  it('go on past the first page in the drawer of what was filtered out', async () => {
    const root = await mount(new FakeServer([watch('kettle')], changes(23, Change_State.SUPPRESSED)), '/');
    const drawer = root.querySelector<HTMLDetailsElement>('details.drawer');
    if (drawer === null) throw new Error('no drawer');
    drawer.open = true;
    drawer.dispatchEvent(new Event('toggle'));
    await until(() => drawer.querySelectorAll('article.change').length === 20);
    button(drawer, '更多').click();
    await until(() => drawer.querySelectorAll('article.change').length === 23);
    expect(buttons(drawer, '更多')).toHaveLength(0);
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
