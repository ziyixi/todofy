/** The console in jsdom against a synthetic owner API: its pages, its one window, and every change the owner can make. */
import { describe, expect, it, vi } from 'vitest';
import { mountApp } from './app.ts';
import { dialog, FakeServer, KEY, open, overviewOf, press, settled } from './test/server.ts';

const main = () => document.querySelector('main')?.textContent ?? '';
const title = () => dialog()?.querySelector('.pc-dialog-title')?.textContent;
const inside = () => dialog() ?? document.createElement('div');

/** Answers the confirmation that is open. */
async function confirm(answer: string): Promise<void> {
  await settled();
  const question = document.querySelector('dialog[data-variant="confirm"]');
  if (question === null) throw new Error('nothing was asked');
  press(answer, question);
  await settled();
  await settled();
}

/** Mounts the page at its address, and gives what draws it anew. */
async function mounted(): Promise<(failed: boolean) => Promise<void>> {
  const root = document.createElement('div');
  document.body.replaceChildren(root);
  let redraw: (failed: boolean) => Promise<void> = () => Promise.reject(new Error('not mounted'));
  await mountApp(root, (given) => (redraw = given));
  return redraw;
}

describe('the pages', () => {
  it('fills the first page from one read and starts at the facts', async () => {
    const { calls } = await open();
    expect(calls.map((call) => call.path)).toEqual(['/api/v1/overview']);
    expect(document.querySelector('main')?.firstElementChild?.className).toBe('pc-facts');
    for (const text of [
      '1.00 / 2.00 TB',
      '120 / 500 GB',
      '1,300 个',
      '空间用在哪',
      '第二副本',
      '每天写入',
      '空间还够多久',
    ])
      expect(main()).toContain(text);
    expect(document.querySelector('.updated')?.textContent).toBe('更新于 12:00');
    expect(document.title).toBe('存储 · 个人控制台');
  });

  it('says how old what it shows is, not when it was drawn', async () => {
    const server = new FakeServer();
    if (server.overview.generateTime === undefined) throw new Error('no time');
    server.overview.generateTime.seconds -= 172_800n;
    await open('overview', server);
    expect(document.querySelector('.updated')?.textContent).toMatch(/^更新于 \d+\/\d+ 12:00$/);
  });

  it('takes away what it kept once the service fails, and says so, also in an open window', async () => {
    // Answers the page through fetch.
    new FakeServer();
    window.location.hash = 'app/tasks-copies';
    const redraw = await mounted();
    expect(main()).toContain('空间用在哪');
    expect(title()).toBe('任务');
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('no network')));
    await redraw(true);
    expect(main()).toContain('读不到存储的状态');
    expect(main()).not.toContain('空间用在哪');
    expect(document.querySelector('.updated')?.textContent).toBe('');
    expect(title()).toBe('读不到存储的状态');
    expect(inside().textContent).not.toContain('每天写入');
  });

  it('draws an open window anew in place, but not a form', async () => {
    const server = new FakeServer();
    const redraw = await mounted();
    window.location.hash = 'new-key';
    window.dispatchEvent(new Event('hashchange'));
    const field = inside().querySelector('input');
    await redraw(false);
    expect(inside().querySelector('input')).toBe(field);
    window.location.hash = 'app/tasks-copies';
    window.dispatchEvent(new Event('hashchange'));
    await settled();
    const [drawn, asked] = [inside().querySelector('.pc-detail-rows'), server.calls.length];
    await redraw(false);
    await settled();
    expect(title()).toBe('任务');
    expect(inside().querySelector('.pc-detail-rows')).not.toBe(drawn);
    expect(server.calls.slice(asked).map((call) => call.path)).toEqual([
      '/api/v1/overview',
      '/api/v1/namespaces/tasks-copies/days?page_size=90',
    ]);
  });

  it('follows the address to the keys and the activity, and marks the tab', async () => {
    await open('keys');
    expect(main()).toContain('所有密钥');
    expect(document.title).toBe('密钥 · 存储 · 个人控制台');
    window.location.hash = 'activity';
    window.dispatchEvent(new Event('hashchange'));
    expect(main()).toContain('最近的失败');
    // A fixed machine key is no row of the keys, and still has a name.
    expect(main()).toContain('服务器备份（系统密钥）');
    expect(document.querySelector('.pc-subtab[aria-current="page"]')?.textContent).toBe('活动');
  });

  it('says why it cannot read, and tries again', async () => {
    const server = new FakeServer();
    vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
    await open('overview', server);
    expect(main()).toContain('读不到存储的状态');
    press('再试一次');
    await settled();
    expect(main()).toContain('空间用在哪');
  });
});

describe('the window', () => {
  it('opens from the address, changes in place and gives the address back when closed', async () => {
    const { calls } = await open('app/tasks-copies');
    expect(title()).toBe('任务');
    await settled();
    expect(calls.at(-1)?.path).toBe('/api/v1/namespaces/tasks-copies/days?page_size=90');
    expect(inside().textContent).toContain('通过，恢复的是 10/2 那份');
    window.location.hash = 'copy/tasks-copies/2026-10-02';
    window.dispatchEvent(new Event('hashchange'));
    expect(document.querySelectorAll('dialog[open]')).toHaveLength(1);
    expect(title()).toBe('任务，10/2');
    expect(inside().textContent).toContain('演练恢复的就是这一份');
    dialog()?.close();
    expect(window.location.hash).toBe('#overview');
    expect(dialog()).toBeNull();
  });

  it.each([
    ['apps', '所有应用占用的空间'],
    ['day/2026-10-03', '10/3 写入了什么'],
    ['space', '额度和连接'],
    ['step/write', '各应用写入'],
    ['step/copies', '第二副本'],
    ['step/scan', '核对'],
    ['step/trash', '回收站'],
    ['step/drills', '恢复演练'],
    [`key/${KEY}`, '样例写入'],
    ['requests/2026-10-03', '10/3 的请求'],
  ])('shows #%s', async (hash, name) => {
    await open(hash);
    expect(title()).toBe(name);
    // Its chart, or the words when there is nothing to draw, comes first.
    expect(inside().querySelector('.pc-detail')?.firstElementChild?.className).toBe('pc-chart');
  });
});

describe('what the owner can change', () => {
  it('sets what an app does at a full quota and whether its old files may be cleaned', async () => {
    const { calls } = await open('app/tasks-copies');
    await settled();
    press('停止写入', inside());
    await settled();
    await settled();
    expect(calls.find((call) => call.method === 'PATCH')).toEqual({
      method: 'PATCH',
      path: '/api/v1/namespaces/tasks-copies?update_mask=tier',
      body: { tier: 'b' },
    });
    expect(document.getElementById('toast')?.textContent).toContain('“任务”额度满了以后停止写入。');
    inside().querySelector<HTMLInputElement>('input[type="checkbox"]')?.click();
    await settled();
    // Off is the field's default, which only the mask names.
    expect(calls.filter((call) => call.method === 'PATCH').at(-1)).toMatchObject({
      path: '/api/v1/namespaces/tasks-copies?update_mask=cleanup_enabled',
      body: {},
    });
  });

  it('sets the quota in GB', async () => {
    const { calls } = await open('space');
    const input = inside().querySelector<HTMLInputElement>('input[type="number"]');
    if (input === null) throw new Error('no quota field');
    input.value = '400';
    press('保存', inside());
    await settled();
    await settled();
    expect(calls.find((call) => call.method === 'PATCH')).toMatchObject({
      path: '/api/v1/quota?update_mask=limit_bytes',
      body: { limit_bytes: 400e9 },
    });
    expect(main()).toContain('120 / 400 GB');
  });

  it('starts a scan, which cannot be started twice', async () => {
    const { calls } = await open('step/scan');
    press('重新核对', inside());
    await settled();
    await settled();
    expect(calls.find((call) => call.method === 'POST')?.path).toBe('/api/v1/objectScan:start');
    expect([...inside().querySelectorAll('button')].find((each) => each.textContent === '核对中…')?.disabled).toBe(
      true,
    );
  });

  it('disconnects Dropbox only after a yes, and connects it with its App key', async () => {
    const { calls } = await open('space');
    press('断开连接', inside());
    await confirm('取消');
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    press('断开连接', inside());
    await confirm('断开');
    expect(calls.find((call) => call.method === 'POST')?.path).toBe('/api/v1/dropbox:disconnect');
    expect(main()).toContain('没连上 Dropbox');
    press('连接 Dropbox', inside());
    await settled();
    expect(calls.at(-2)).toMatchObject({ path: '/api/v1/dropbox:connect', body: { app_key: 'syntheticappkey' } });
  });

  it('makes a key, shows it once, and revokes one after a yes', async () => {
    const { calls } = await open('new-key');
    const [label, namespace, updateKeys] = [...inside().querySelectorAll<HTMLInputElement>('input')];
    if (label === undefined || namespace === undefined || updateKeys === undefined) throw new Error('no form');
    expect(updateKeys.closest('[hidden]')).not.toBeNull();
    label.value = '导出';
    namespace.value = 'exports';
    press('读取和新建', inside());
    expect(updateKeys.closest('[hidden]')).toBeNull();
    updateKeys.value = 'latest.json, *index.json';
    press('创建', inside());
    await settled();
    await settled();
    const sent = calls.find((call) => call.method === 'POST');
    expect(sent?.path).toMatch(/^\/api\/v1\/clients\?request_id=[0-9a-f-]{36}$/);
    expect(sent?.body).toEqual({
      label: '导出',
      namespace: 'exports',
      access: 'append',
      update_keys: ['latest.json', '*index.json'],
    });
    expect(title()).toBe('新密钥');
    expect(inside().textContent).toContain('sto_');
    press('完成', inside());
    window.dispatchEvent(new Event('hashchange'));
    expect(document.body.textContent).not.toContain('sto_');
    expect(main()).toContain('导出');

    press('样例写入');
    window.dispatchEvent(new Event('hashchange'));
    press('撤销这个密钥', inside());
    await confirm('撤销');
    expect(calls.find((call) => call.method === 'DELETE')?.path).toBe(`/api/v1/clients/${KEY}`);
    expect(main()).not.toContain('样例写入');
  });

  it('says why a change was refused and keeps what is stored', async () => {
    const server = await open('app/tasks-copies');
    await settled();
    server.refusal = 'RESTORE_RUNNING';
    press('停止写入', inside());
    await settled();
    await settled();
    expect(document.getElementById('toast')?.textContent).toContain('正在从备份恢复');
    expect(inside().querySelector('[aria-pressed="true"]')?.textContent).toBe('照常写入');
  });
});

describe('a store with little in it', () => {
  it('draws the pages before anything was recorded', async () => {
    const bare = overviewOf({
      days: [],
      copies: [],
      usage: [],
      clients: [],
      recentFailures: [],
      cleanupBatches: [],
      objectScan: undefined,
      firstCountedDay: undefined,
    });
    for (const hash of ['overview', 'keys', 'activity', 'app/tasks-copies', 'space', 'step/trash', 'step/scan']) {
      await open(hash, new FakeServer(bare));
      expect(main()).not.toBe('');
    }
    expect(main()).toContain('还算不出');
  });
});
