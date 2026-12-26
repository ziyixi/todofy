import { Link_Visibility } from '@ziyixi/proto/links/ui/v1/link_pb';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { chooseOption } from '@ziyixi/ui-dom/testing';
import { vi } from 'vitest';
import { FakeServer, link, NOW } from './test/fakeServer.ts';
import { mountLauncher, type Host } from './view.ts';

interface Page {
  readonly root: HTMLElement;
  readonly host: Host & {
    readonly visited: string[];
    readonly copied: string[];
    readonly downloads: { name: string; text: string }[];
  };
}

async function mount(server: FakeServer, path = '/_/'): Promise<Page> {
  const { ready, ...page } = open(server, path);
  await ready;
  return page;
}

/** The page before its list has come. */
function open(server: FakeServer, path = '/_/'): Page & { readonly ready: Promise<void> } {
  server.install();
  window.history.replaceState(null, '', path);
  const root = document.createElement('div');
  document.body.append(root);
  const visited: string[] = [];
  const copied: string[] = [];
  const downloads: { name: string; text: string }[] = [];
  const host = {
    now: () => NOW,
    navigate: (target: string) => visited.push(target),
    copy: (text: string) => {
      copied.push(text);
      return Promise.resolve();
    },
    download: (name: string, text: string) => downloads.push({ name, text }),
    visited,
    copied,
    downloads,
  };
  return { root, host, ready: mountLauncher(root, host) };
}

/** jsdom has no layout and no scrollIntoView: a stand-in that records what was brought into sight. */
function sights(): string[] {
  const seen: string[] = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    seen.push(this.getAttribute('data-key') ?? this.className);
  };
  onTestFinished(() => {
    delete (Element.prototype as Partial<Element>).scrollIntoView;
  });
  return seen;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i += 1) await settle();
  expect(check(), document.body.textContent).toBe(true);
}

function search(root: HTMLElement): HTMLInputElement {
  return root.querySelector<HTMLInputElement>('#q') as HTMLInputElement;
}

function type(input: HTMLInputElement, text: string): void {
  input.value = text;
  input.dispatchEvent(new Event('input'));
}

function press(input: HTMLElement, key: string): void {
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
}

const keys = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>('.row[data-key]')].map((row) => row.dataset['key']);

function button(scope: ParentNode, label: string): HTMLButtonElement {
  const found = [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) => candidate.textContent === label,
  );
  if (found === undefined) throw new Error(`no button ${label}`);
  return found;
}

function row(root: HTMLElement, key: string): HTMLElement {
  return root.querySelector<HTMLElement>(`.row[data-key="${key}"]`) as HTMLElement;
}

function fill(root: HTMLElement, values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    const input = root.querySelector<HTMLInputElement | HTMLSelectElement>(`[name="${name}"]`);
    if (input === null) throw new Error(`no input ${name}`);
    input.value = value;
  }
}

function submit(root: HTMLElement): void {
  root.querySelector('form')?.dispatchEvent(new Event('submit', { cancelable: true }));
}

const valueOf = (root: HTMLElement, name: string) => root.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value;
const title = (root: HTMLElement) => root.querySelector('main h2')?.textContent;
const problem = (root: HTMLElement) => root.querySelector('.error')?.textContent ?? '';

const toastRegionOf = (root: HTMLElement) =>
  (root.parentElement?.querySelector('#toast') ?? root.querySelector('#toast')) as HTMLElement;
const toast = (root: HTMLElement) => toastRegionOf(root)?.textContent ?? '';

describe('the launcher', () => {
  it('lists every link, filters as you type, and opens the best match with the typed path', async () => {
    const server = new FakeServer([
      link('gh', { description: 'Code' }),
      link('mail'),
      link('ghost', { visibility: Link_Visibility.PUBLIC }),
    ]);
    server.pageSize = 2;
    const { root, host } = await mount(server);
    expect(keys(root)).toEqual(['gh', 'ghost', 'mail']);
    expect(server.calls.filter((call) => call.path.startsWith('/_/api/v1/links?'))).toHaveLength(2);
    expect(row(root, 'ghost').textContent).toContain('公开');
    expect(row(root, 'gh').textContent).toContain('私有');
    type(search(root), 'gh ziyixi/todofy');
    expect(keys(root)).toEqual(['gh', 'ghost']);
    expect(row(root, 'gh').querySelector('a')?.getAttribute('href')).toBe('/gh/ziyixi/todofy');
    press(search(root), 'Enter');
    expect(host.visited).toEqual(['/gh/ziyixi/todofy']);
    press(search(root), 'ArrowDown');
    press(search(root), 'Enter');
    expect(host.visited.at(-1)).toBe('/ghost');
  });

  it('opens the typed name on Enter while the list is on its way, when it failed, and when it does not have it', async () => {
    const server = new FakeServer([link('gh')]);
    let answer = () => {};
    server.slow = new Promise((resolve) => (answer = resolve));
    const early = open(server);
    type(search(early.root), 'gh a/b');
    press(search(early.root), 'Enter');
    expect(early.host.visited).toEqual(['/gh/a/b']);
    expect(early.root.querySelector('form')).toBeNull();
    answer();
    await early.ready;
    document.body.replaceChildren();

    server.drops = () => true;
    const failed = await mount(server);
    type(search(failed.root), 'gh');
    press(search(failed.root), 'Enter');
    expect(failed.host.visited).toEqual(['/gh']);
    document.body.replaceChildren();

    // Made on the phone after this list was read; a name that is free comes back as /_/k/<name> and its form.
    server.drops = () => false;
    const { root, host } = await mount(server);
    type(search(root), 'newer');
    press(search(root), 'Enter');
    expect(host.visited).toEqual(['/newer']);
    type(search(root), '没有');
    press(search(root), 'Enter');
    expect(host.visited).toHaveLength(1);
  });

  it('leaves Enter to an input method that is composing', async () => {
    const { root, host } = await mount(new FakeServer([link('gh')]));
    type(search(root), 'gh');
    search(root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
    search(root).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, keyCode: 229 }));
    expect(host.visited).toEqual([]);
  });

  it('keeps the row the arrow keys chose in sight, and stops at the last one', async () => {
    const seen = sights();
    const { root } = await mount(new FakeServer([link('a'), link('b'), link('c')]));
    for (let i = 0; i < 5; i += 1) press(search(root), 'ArrowDown');
    expect(seen).toEqual(['b', 'c', 'c', 'c', 'c']);
    press(search(root), 'ArrowUp');
    expect(root.querySelector<HTMLElement>('.row.selected')?.dataset['key']).toBe('b');
  });

  it('copies a link and shows what it copied', async () => {
    const { root, host } = await mount(new FakeServer([link('gh')]));
    button(row(root, 'gh'), '复制').click();
    await until(() => host.copied.length === 1);
    expect(host.copied).toEqual([`${window.location.origin}/gh`]);
  });

  it('creates a link from the search box, with CSRF and a request ID, and undoes it', async () => {
    const server = new FakeServer([link('gh')]);
    const { root } = await mount(server);
    type(search(root), 'New');
    button(root, '新建 s/new').click();
    expect(root.querySelector<HTMLInputElement>('[name="key"]')?.value).toBe('new');
    fill(root, { target: 'https://new.example.com/', tags: 'a, b' });
    chooseOption(root, '可见性', '公开：任何人可用');
    submit(root);
    await until(() => keys(root).includes('new'));
    const [call] = server.mutations('/_/api/v1/links');
    expect(call?.headers['x-csrf-token']).toBe('1');
    expect(call?.path).toMatch(/link_id=new&request_id=[0-9a-f-]{36}$/);
    expect(call?.body).toEqual({
      target: 'https://new.example.com/',
      path_mode: 'exact',
      visibility: 'public',
      tags: ['a', 'b'],
    });
    expect(document.querySelector('#toast')?.textContent).toContain('已创建 s/new');
    button(document, '撤销').click();
    await until(() => !keys(root).includes('new'));
    expect(server.links.get('new')?.deleteTime).toBeDefined();
  });

  it('edits with the etag, undoes the edit with a rollback, and shows a conflict', async () => {
    const server = new FakeServer([link('gh', { description: 'old' })]);
    const { root } = await mount(server);
    button(row(root, 'gh'), '编辑').click();
    fill(root, { description: 'new' });
    submit(root);
    await until(() => row(root, 'gh').textContent.includes('new'));
    const [update] = server.mutations('/_/api/v1/links/gh');
    expect(update?.method).toBe('PATCH');
    expect(update?.body).toMatchObject({ etag: 'etag-gh-1', description: 'new' });
    const edited = server.links.get('gh')?.etag;
    button(document, '撤销').click();
    await until(() => row(root, 'gh').textContent.includes('old'));
    // The undo carries the etag of the edit it undoes (AIP-154).
    expect(server.mutations(':rollback')[0]?.body).toMatchObject({ revision_id: '1', etag: edited });
    // Someone else changed it: what was typed stays, the rest is the current link's, and the next save goes through.
    button(row(root, 'gh'), '编辑').click();
    const elsewhere = { target: 'https://elsewhere.example.com/', etag: 'etag-other', revisionId: '9' };
    server.links.set('gh', link('gh', { ...elsewhere, description: 'old' }));
    fill(root, { description: 'mine' });
    submit(root);
    await until(() => problem(root).includes('已在别处修改'));
    expect(problem(root)).toContain('你改的还在');
    expect([valueOf(root, 'description'), valueOf(root, 'target')]).toEqual(['mine', elsewhere.target]);
    // The same field changed here and there is named before one replaces the other.
    server.links.set('gh', link('gh', { ...elsewhere, description: 'theirs', etag: 'etag-third', revisionId: '10' }));
    submit(root);
    await until(() => problem(root).includes('描述两边都改了'));
    expect(valueOf(root, 'description')).toBe('mine');
    submit(root);
    await until(() => root.querySelector('form') === null);
    expect(server.links.get('gh')).toMatchObject({ description: 'mine', target: elsewhere.target });
  });

  it('goes back to the row that was edited, saved or not', async () => {
    const seen = sights();
    const { root } = await mount(new FakeServer([link('a'), link('b')]));
    button(row(root, 'b'), '编辑').click();
    fill(root, { description: 'new' });
    submit(root);
    await until(() => root.querySelector('form') === null);
    expect(seen).toEqual(['b']);
    expect(document.activeElement).toBe(button(row(root, 'b'), '编辑'));
    button(row(root, 'a'), '编辑').click();
    button(root.querySelector('form') as HTMLElement, '取消').click();
    expect(document.activeElement).toBe(button(row(root, 'a'), '编辑'));
  });

  it('keeps a filled form: 新建 goes back to it, and 撤销 brings back one that was closed or replaced', async () => {
    const { root } = await mount(new FakeServer([link('gh')]));
    button(root, '新建').click();
    fill(root, { key: 'passport', target: 'https://travel.example.com/' });
    chooseOption(root, '可见性', '公开：任何人可用');
    button(root, '新建').click();
    expect([valueOf(root, 'key'), valueOf(root, 'target')]).toEqual(['passport', 'https://travel.example.com/']);
    // Another row's 编辑, then Esc: each time what was typed can be had back, the choice too.
    button(row(root, 'gh'), '编辑').click();
    expect(title(root)).toBe('编辑 s/gh');
    expect(toast(root)).toContain('没有保存');
    button(document, '撤销').click();
    expect(title(root)).toBe('新建短链接');
    press(root.querySelector('[name="target"]') as HTMLElement, 'Escape');
    expect(root.querySelector('form')).toBeNull();
    button(document, '撤销').click();
    expect(['key', 'target', 'visibility'].map((name) => valueOf(root, name))).toEqual([
      'passport',
      'https://travel.example.com/',
      'public',
    ]);
  });

  it('closes a form nothing was typed in without a word', async () => {
    // An imported description may hold a line break, which the input drops by itself.
    const { root } = await mount(new FakeServer([link('gh', { description: 'first\nsecond' })]));
    button(root, '新建').click();
    button(row(root, 'gh'), '编辑').click();
    button(root.querySelector('form') as HTMLElement, '取消').click();
    expect(root.querySelector('form')).toBeNull();
    expect(toast(root)).toBe('');
  });

  it('leaves another form alone when a slow save is answered, and offers one back that was refused', async () => {
    const server = new FakeServer([link('gh', { description: 'old' }), link('mail')]);
    const { root } = await mount(server);
    /** Saves `description` on gh with a slow answer, and fills mail's form before it comes. */
    const saveThenEdit = async (description: string) => {
      let answer = () => {};
      server.slow = new Promise((resolve) => (answer = resolve));
      button(row(root, 'gh'), '编辑').click();
      fill(root, { description });
      submit(root);
      button(row(root, 'mail'), '编辑').click();
      // The save tells its own end, so nothing is called unsaved yet.
      expect(toast(root)).not.toContain('没有保存');
      fill(root, { description: 'typed meanwhile' });
      answer();
      await settle();
    };
    await saveThenEdit('new');
    await until(() => toast(root).includes('已保存 s/gh'));
    expect([title(root), valueOf(root, 'description')]).toEqual(['编辑 s/mail', 'typed meanwhile']);
    button(root.querySelector('form') as HTMLElement, '取消').click();

    server.links.set('gh', link('gh', { description: 'theirs', etag: 'etag-other', revisionId: '9' }));
    toastRegionOf(root).replaceChildren();
    await saveThenEdit('precious');
    await until(() => toast(root).includes('s/gh 没有保存'));
    expect([title(root), valueOf(root, 'description')]).toEqual(['编辑 s/mail', 'typed meanwhile']);
    button(document, '重新打开').click();
    expect([title(root), valueOf(root, 'description')]).toEqual(['编辑 s/gh', 'precious']);
    expect(toast(root)).toContain('已关闭，填的内容没有保存');
  });

  it('lets the browser ask before the page goes only while a form holds something typed', async () => {
    const listen = vi.spyOn(window, 'addEventListener');
    const { root } = await mount(new FakeServer([link('gh')]));
    const leave = listen.mock.calls.find(([name]) => name === 'beforeunload')?.[1] as (event: Event) => void;
    const asks = () => {
      const event = new Event('beforeunload', { cancelable: true });
      leave(event);
      return event.defaultPrevented;
    };
    expect(asks()).toBe(false);
    button(row(root, 'gh'), '编辑').click();
    expect(asks()).toBe(false);
    fill(root, { description: 'typed' });
    expect(asks()).toBe(true);
    button(root.querySelector('form') as HTMLElement, '取消').click();
    expect(asks()).toBe(false);
  });

  it('leaves Escape to an input method that is composing', async () => {
    const { root } = await mount(new FakeServer([link('gh')]));
    button(row(root, 'gh'), '编辑').click();
    const input = root.querySelector('[name="description"]') as HTMLElement;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, keyCode: 229 }));
    expect(title(root)).toBe('编辑 s/gh');
    press(input, 'Escape');
    expect(root.querySelector('form')).toBeNull();
  });

  it('does not undo an edit over a later change made elsewhere: it shows the current link', async () => {
    const server = new FakeServer([link('gh', { description: 'old' })]);
    const { root } = await mount(server);
    button(row(root, 'gh'), '编辑').click();
    fill(root, { description: 'new' });
    submit(root);
    await until(() => row(root, 'gh').textContent.includes('new'));
    // The phone edits the link after this tab's edit, before its undo.
    server.links.set('gh', link('gh', { description: 'phone', etag: 'etag-phone', revisionId: '3' }));
    button(document, '撤销').click();
    await until(() => document.querySelector('#toast')?.textContent.includes('已在别处修改') === true);
    expect(row(root, 'gh').textContent).toContain('phone');
    expect(server.links.get('gh')?.description).toBe('phone');
  });

  it('deletes and restores through the toast, and lists deleted links on request', async () => {
    const server = new FakeServer([link('gh'), link('mail')]);
    const { root } = await mount(server);
    button(row(root, 'gh'), '删除').click();
    await until(() => !keys(root).includes('gh'));
    button(document, '撤销').click();
    await until(() => keys(root).includes('gh'));
    expect(server.mutations(':undelete')).toHaveLength(1);
    button(row(root, 'gh'), '删除').click();
    await until(() => !keys(root).includes('gh'));
    (root.querySelector('.pc-check input') as HTMLInputElement).click();
    await until(() => keys(root).includes('gh'));
    expect(row(root, 'gh').textContent).toContain('已删除');
    button(row(root, 'gh'), '恢复').click();
    await until(() => !row(root, 'gh').textContent.includes('已删除'));
  });

  it('shows the current link after a refused delete or restore, and the next try works', async () => {
    const server = new FakeServer([link('gh', { description: 'old' })]);
    const { root } = await mount(server);
    // The phone edits the link while this list is open.
    server.links.set('gh', link('gh', { description: 'phone', etag: 'etag-phone', revisionId: '2' }));
    button(row(root, 'gh'), '删除').click();
    await until(() => document.querySelector('#toast')?.textContent.includes('已在别处修改') === true);
    expect(row(root, 'gh').textContent).toContain('phone');
    expect(server.links.get('gh')?.deleteTime).toBeUndefined();
    (root.querySelector('.pc-check input') as HTMLInputElement).click();
    button(row(root, 'gh'), '删除').click();
    await until(() => row(root, 'gh').textContent.includes('已删除'));
    // The phone restores and deletes it again.
    const deleteTime = timestampFromMs(NOW);
    server.links.set('gh', link('gh', { description: 'again', etag: 'etag-again', revisionId: '4', deleteTime }));
    button(row(root, 'gh'), '恢复').click();
    await until(() => row(root, 'gh').textContent.includes('again'));
    button(row(root, 'gh'), '恢复').click();
    await until(() => !row(root, 'gh').textContent.includes('已删除'));
    expect(server.links.get('gh')?.deleteTime).toBeUndefined();
  });

  it('takes a link that was deleted elsewhere off the list, and lets an edit of it go on after 恢复它', async () => {
    const server = new FakeServer([link('gh'), link('mail', { description: 'old' })]);
    const { root } = await mount(server);
    const deleteTime = timestampFromMs(NOW);
    server.links.set('gh', link('gh', { etag: 'etag-gone', deleteTime }));
    button(row(root, 'gh'), '删除').click();
    await until(() => toast(root).includes('s/gh 已在别处删除'));
    expect(keys(root)).toEqual(['mail']);
    button(row(root, 'mail'), '编辑').click();
    fill(root, { description: 'mine' });
    server.links.set('mail', link('mail', { description: 'old', etag: 'etag-gone', deleteTime }));
    submit(root);
    await until(() => problem(root).includes('s/mail 已删除'));
    button(root.querySelector('.error') as HTMLElement, '恢复它').click();
    await until(() => problem(root).includes('已恢复'));
    expect(valueOf(root, 'description')).toBe('mine');
    submit(root);
    await until(() => root.querySelector('form') === null);
    expect(server.links.get('mail')).toMatchObject({ description: 'mine', deleteTime: undefined });
  });

  it('leaves a form that was opened while 恢复它 waited for its answer', async () => {
    const server = new FakeServer([link('gh'), link('mail')]);
    const { root } = await mount(server);
    button(row(root, 'gh'), '编辑').click();
    server.links.set('gh', link('gh', { etag: 'etag-gone', deleteTime: timestampFromMs(NOW) }));
    submit(root);
    await until(() => problem(root).includes('s/gh 已删除'));
    let answer = () => {};
    server.slow = new Promise((resolve) => (answer = resolve));
    const restore = button(root.querySelector('.error') as HTMLElement, '恢复它');
    restore.click();
    // A second press would be refused: the link is not deleted any more.
    expect(restore.disabled).toBe(true);
    button(row(root, 'mail'), '编辑').click();
    fill(root, { description: 'typed meanwhile' });
    answer();
    await until(() => toast(root).includes('已恢复 s/gh'));
    expect([title(root), valueOf(root, 'description')]).toEqual(['编辑 s/mail', 'typed meanwhile']);
  });

  it('offers to restore a deleted key instead of creating it', async () => {
    const server = new FakeServer([link('gh', { deleteTime: timestampFromMs(NOW) })]);
    const { root } = await mount(server);
    button(root, '新建').click();
    fill(root, { key: 'gh', target: 'https://other.example.com/' });
    submit(root);
    await until(() => root.querySelector('.error')?.textContent.includes('已删除') === true);
    button(root.querySelector('.error') as HTMLElement, '恢复它').click();
    await until(() => root.querySelector('main h2')?.textContent === '编辑 s/gh');
    expect(server.links.get('gh')?.deleteTime).toBeUndefined();
  });

  it('refuses tags and keys the Worker would refuse, before sending', async () => {
    const server = new FakeServer();
    const { root } = await mount(server);
    button(root, '新建').click();
    fill(root, { key: 'api', target: 'https://a.example.com/' });
    submit(root);
    expect(root.querySelector('.error')?.textContent).toContain('保留名');
    fill(root, { key: 'ok', tags: 'bad_tag' });
    submit(root);
    expect(root.querySelector('.error')?.textContent).toContain('标签');
    expect(server.mutations()).toEqual([]);
  });

  it('says where {path} belongs when the target and the chosen 路径 do not fit', async () => {
    const server = new FakeServer();
    const { root } = await mount(server);
    button(root, '新建').click();
    fill(root, { key: 'find', target: 'https://example.com/{path}' });
    submit(root);
    expect(problem(root)).toBe('{path} 只能用在模板里');
    fill(root, { target: 'https://example.com/search' });
    chooseOption(root, '路径', '模板：替换目标中的 {path}');
    submit(root);
    expect(problem(root)).toBe('模板的目标网址里要有 {path}');
    expect(server.mutations()).toEqual([]);
    fill(root, { target: 'https://example.com/search?q={path}' });
    submit(root);
    await until(() => keys(root).includes('find'));
  });
});

describe('/_/k/<key>', () => {
  it('opens the form to create a key that does not exist', async () => {
    const { root } = await mount(new FakeServer(), '/_/k/Fresh/some/path');
    await until(() => root.querySelector('form') !== null);
    expect(root.querySelector<HTMLInputElement>('[name="key"]')?.value).toBe('fresh');
    // The reason comes before the fields: on a phone the end of the form is out of sight.
    expect(root.querySelector('main h2 + .note')?.textContent).toContain('还不存在');
    expect(window.location.pathname).toBe('/_/');
  });

  it('opens an expired link for editing', async () => {
    const { root } = await mount(new FakeServer([link('old', { expireTime: timestampFromMs(NOW - 1) })]), '/_/k/old');
    await until(() => root.querySelector('main h2')?.textContent === '编辑 s/old');
    expect(root.querySelector('main h2 + .note')?.textContent).toContain('已过期');
  });

  it('offers to restore a deleted link before anything else', async () => {
    const { root } = await mount(new FakeServer([link('gone', { deleteTime: timestampFromMs(NOW) })]), '/_/k/gone+');
    const note = root.querySelector('main h2 + .note') as HTMLElement;
    expect(note.textContent).toContain('s/gone 已删除');
    expect(root.querySelector('form')?.contains(document.activeElement)).toBe(false);
    button(note, '恢复它').click();
    await until(() => title(root) === '编辑 s/gone');
    expect(root.querySelector('main h2 + .note')?.textContent).toContain('已恢复');
  });
});

describe('import and export', () => {
  it('exports every page as one JSON Lines file', async () => {
    const server = new FakeServer([link('a'), link('b'), link('c', { deleteTime: timestampFromMs(NOW) })]);
    server.exportPageSize = 1;
    const { root, host } = await mount(server);
    button(root, '导出').click();
    await until(() => host.downloads.length === 1);
    expect(host.downloads[0]?.name).toBe('links-2026-10-01.jsonl');
    expect(
      host.downloads[0]?.text
        .trimEnd()
        .split('\n')
        .map((line) => (JSON.parse(line) as { name: string }).name),
    ).toEqual(['links/a', 'links/b']);
  });

  it('imports a large file in parts and names the skipped lines of the file', async () => {
    const server = new FakeServer([link('k5')]);
    const { root } = await mount(server);
    const lines = Array.from({ length: 150 }, (_, n) =>
      JSON.stringify({ name: `links/k${String(n)}`, target: `https://k${String(n)}.example.com/` }),
    );
    lines.splice(120, 0, 'not json');
    let answer = () => {};
    server.slow = new Promise((resolve) => (answer = resolve));
    importText(root, lines.join('\n'));
    await until(() => result(root) === '正在导入…');
    answer();
    await until(() => result(root).includes('已导入'));
    expect(server.mutations(':import')).toHaveLength(2);
    expect(result(root)).toBe('已导入 149 个，跳过 2 行：第 6 行已存在；第 121 行格式不对。关闭');
    expect(keys(root)).toHaveLength(150);
    // It stays until it is closed, and the same file once more says why nothing came in.
    button(root.querySelector('.import') as HTMLElement, '关闭').click();
    expect(result(root)).toBe('');
    importText(root, lines.join('\n'));
    await until(() => result(root).includes('跳过'));
    expect(result(root)).toContain('150 行已存在（从第 1 行起）；第 121 行格式不对');
  });

  it('says how far an import came that broke off, and lists what went in', async () => {
    const server = new FakeServer();
    const { root } = await mount(server);
    server.drops = (call) => call.path.includes(':import') && server.mutations(':import').length > 1;
    importText(
      root,
      Array.from({ length: 150 }, (_, n) =>
        JSON.stringify({ name: `links/k${String(n)}`, target: `https://k${String(n)}.example.com/` }),
      ).join('\n'),
    );
    await vi.waitFor(() => expect(result(root)).toContain('导入到第 101 行停下了'), { timeout: 4000 });
    expect(result(root)).toContain('已导入 100 个');
    expect(keys(root)).toHaveLength(100);
    expect(root.querySelector<HTMLInputElement>('input[type="file"]')?.disabled).toBe(false);
  });
});

const result = (root: HTMLElement) => root.querySelector('.import')?.textContent ?? '';

function importText(root: HTMLElement, text: string): void {
  const input = root.querySelector<HTMLInputElement>('input[type="file"]') as HTMLInputElement;
  Object.defineProperty(input, 'files', { value: [new File([text], 'links.jsonl')], configurable: true });
  input.dispatchEvent(new Event('change'));
}

describe('failures', () => {
  it('shows a load failure with 重试 instead of an empty list', async () => {
    const server = new FakeServer();
    server.drops = () => true;
    const { root } = await mount(server);
    const status = root.querySelector('.status') as HTMLElement;
    expect(status.textContent).toContain('网络异常');
    expect(root.textContent).not.toContain('还没有短链接');
    expect(toast(root)).toBe('');
    server.drops = () => false;
    button(status, '重试').click();
    await until(() => root.querySelector('.more')?.textContent === '还没有短链接');
    expect(status.textContent).toBe('');
  });

  it('opens the form of /_/k/<key> after 重试', async () => {
    const server = new FakeServer([link('gh')]);
    server.drops = () => true;
    const { root } = await mount(server, '/_/k/gh');
    expect(root.querySelector('form')).toBeNull();
    server.drops = () => false;
    button(root.querySelector('.status') as HTMLElement, '重试').click();
    await until(() => title(root) === '编辑 s/gh');
    expect(keys(root)).toEqual(['gh']);
  });
});

describe('the shell', () => {
  it('puts the app switcher, the search box and 新建 in the shared app bar', async () => {
    const { root } = await mount(new FakeServer([link('docs')]));
    expect(root.querySelector('.pc-appbar .pc-switcher-button')?.getAttribute('aria-label')).toBe('短链接，切换应用');
    expect(root.querySelector('.pc-appbar #q')).not.toBeNull();
    expect(root.querySelector(".pc-appbar-end .pc-btn[data-kind='primary']")?.textContent).toBe('新建');
  });
});
