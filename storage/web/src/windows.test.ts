/** What the windows say of what went wrong, and what they keep of the owner's while they are drawn anew. */
import { Client_Access, ClientSchema } from '@ziyixi/proto/storage/ui/v1/client_pb';
import { BackupCopy_DrillState as Drill } from '@ziyixi/proto/storage/ui/v1/history_pb';
import { CleanupBatch_State, ObjectScan_State } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { describe, expect, it, vi } from 'vitest';
import { NOW } from './test/now.ts';
import { dayOf, dialog, FakeServer, open, overviewOf, press, settled } from './test/server.ts';

const HOUR = 3_600_000;
const inside = () => dialog() ?? document.createElement('div');
const words = () => inside().querySelector('.pc-detail')?.textContent ?? '';
const title = () => inside().querySelector('.pc-dialog-title')?.textContent;
const said = () => document.getElementById('toast')?.textContent ?? '';
const at = (back: number) => timestampFromMs(NOW - back);

function field(selector: string): HTMLInputElement {
  const input = inside().querySelector<HTMLInputElement>(selector);
  if (input === null) throw new Error(`no field ${selector}`);
  return input;
}

const submit = () =>
  inside()
    .querySelector('form')
    ?.dispatchEvent(new Event('submit', { cancelable: true }));

/** Lets a change, the read after it and the redraw run. */
async function done(): Promise<void> {
  await settled();
  await settled();
  await settled();
}

describe('a new key', () => {
  async function form(): Promise<FakeServer> {
    const server = await open('new-key');
    field('input').value = '导出';
    field('input[list]').value = 'exports';
    return server;
  }
  const made = (server: FakeServer) => server.calls.filter((call) => call.method === 'POST');

  it('is made once however often the form is sent, and stays in the window', async () => {
    const server = await form();
    submit();
    expect(inside().querySelector('button[type="submit"]')?.textContent).toBe('正在创建…');
    submit();
    await done();
    expect(made(server)).toHaveLength(1);
    expect(words()).toContain('sto_');
    expect(said()).toContain('密钥已创建。');
  });

  it('keeps a key after Escape, a stray press, Back or a refresh until the owner finishes', async () => {
    await form();
    submit();
    await done();
    const box = inside();
    expect(box.getAttribute('closedby')).toBe('none');
    expect(box.querySelector('[aria-label="关闭"]')).toBeNull();
    box.dispatchEvent(new Event('cancel', { cancelable: true }));
    box.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    window.location.hash = 'keys';
    await done();
    press('刷新', document.body);
    await done();
    expect(words()).toContain('sto_');
    press('完成', inside());
    await done();
    expect(dialog()).toBeNull();
    expect(window.location.hash).toBe('#keys');
  });

  it('that never arrived is said to be lost, and is revoked before another is made', async () => {
    const server = await form();
    server.loseAnswer = true;
    submit();
    await done();
    expect(title()).toBe('新建密钥');
    submit();
    await done();
    expect(words()).toContain('它的内容没有收到，也不能再看一次');
    expect(words()).not.toContain('只显示这一次');
    expect(said()).not.toContain('密钥已创建');
    press('撤销它，再建一个', inside());
    await done();
    const [first] = made(server);
    const id = new URLSearchParams(first?.path.split('?')[1]).get('request_id') ?? '';
    expect(server.calls.find((call) => call.method === 'DELETE')?.path).toBe(`/api/v1/clients/${id}`);
    expect([title(), field('input').value]).toEqual(['新建密钥', '导出']);
    submit();
    await done();
    expect(words()).toContain('sto_');
    expect(new Set(made(server).map((call) => call.path)).size).toBe(2);
  });

  it('is shown although its window was closed while it was made', async () => {
    await form();
    submit();
    dialog()?.close();
    await done();
    expect(words()).toContain('sto_');
    expect(window.location.hash).toBe('#new-key');
  });

  it('is called the same in the form, the list and its window', async () => {
    const client = (access: Client_Access) =>
      create(ClientSchema, {
        name: `clients/00000000-0000-4000-8000-00000000000${access}`,
        label: `样例 ${access}`,
        namespace: 'sample-data',
        access,
        createTime: at(HOUR),
      });
    const kinds = [Client_Access.READ_ONLY, Client_Access.READ_WRITE, Client_Access.APPEND];
    const server = new FakeServer(overviewOf({ clients: kinds.map(client) }));
    await open('new-key', server);
    const offered = [...inside().querySelectorAll('.access-choice button')].map((option) => option.textContent);
    expect(offered).toHaveLength(3);
    await open('keys', server);
    const listed = [...document.querySelectorAll('main .key-line .pc-tag')].map((tag) => tag.textContent);
    expect(new Set(listed)).toEqual(new Set(offered));
    await open(`key/00000000-0000-4000-8000-00000000000${Client_Access.APPEND}`, server);
    expect(words()).toContain(`权限${listed[2] ?? ''}`);
  });
});

describe('a window drawn anew', () => {
  it('stays where it was scrolled to after a setting, and starts at its top for another thing', async () => {
    await open('app/tasks-copies');
    await settled();
    inside().scrollTop = 300;
    press('停止写入', inside());
    await done();
    expect(inside().querySelector('.setting [aria-pressed="true"]')?.textContent).toBe('停止写入');
    expect(inside().scrollTop).toBe(300);
    window.location.hash = 'app/sample-data';
    window.dispatchEvent(new Event('hashchange'));
    expect(inside().scrollTop).toBe(0);
  });

  it('keeps the 90 days it shows while they are read again', async () => {
    const server = await open('app/tasks-copies');
    await settled();
    expect(words()).toContain('每天有多大');
    const answer = server.holdDays();
    press('停止写入', inside());
    await done();
    expect(server.calls.at(-1)?.path).toContain('/days');
    expect(words()).toContain('每天有多大');
    server.overview = overviewOf({ days: [] });
    answer();
    await done();
    expect(words()).toContain('每天的大小刚开始记');
  });

  it('keeps a number that was refused, and shows the stored one once it is saved', async () => {
    const server = await open('space');
    field('input[type="number"]').value = '450';
    server.refusal = 'UNAVAILABLE';
    submit();
    await done();
    expect(said()).not.toBe('');
    expect(field('input[type="number"]').value).toBe('450');
    server.refusal = null;
    submit();
    await done();
    expect([field('input[type="number"]').value, field('input[type="number"]').defaultValue]).toEqual(['450', '450']);
  });
});

describe('a page left open', () => {
  const comeBack = async (server: FakeServer, later: number) => {
    vi.setSystemTime(NOW + later);
    server.overview = overviewOf({ generateTime: timestampFromMs(NOW + later) });
    const before = server.calls.length;
    // As a browser fires it: at the document, from where it bubbles to the window.
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
    await done();
    return server.calls.length - before;
  };
  const updated = () => document.querySelector('.updated')?.textContent;

  it('is read again when the owner comes back to it, not after a moment away', async () => {
    const server = await open();
    expect(await comeBack(server, 60_000)).toBe(0);
    expect(await comeBack(server, 22 * HOUR)).toBe(1);
    expect(updated()).toBe('更新于 10:00');
  });

  it('is left alone under the owner’s hands, and says of which day it is', async () => {
    const server = await open('space');
    field('input[type="number"]').focus();
    expect(await comeBack(server, 22 * HOUR)).toBe(0);
    expect(updated()).toMatch(/^更新于 \d+\/\d+ 12:00$/);
  });
});

describe('the connection to Dropbox', () => {
  it.each([
    ['denied', '取消'],
    ['expired', '过期'],
    ['failed', '没有给出授权'],
  ])('that came to nothing (%s) is said once', async (outcome, word) => {
    window.history.replaceState(null, '', `/?dropbox=${outcome}#space`);
    new FakeServer();
    const { mountApp } = await import('./app.ts');
    const drawn = mountApp(document.body.appendChild(document.createElement('div')));
    // jsdom has no popovers; with them the toast stands in the window that is open when it is said.
    const region = document.getElementById('toast');
    Object.assign(region ?? {}, { showPopover: () => undefined, hidePopover: () => undefined });
    await drawn;
    expect(inside().contains(region)).toBe(true);
    expect(said()).toContain('没有连接');
    expect(said()).toContain(word);
    expect(window.location.search + window.location.hash).toBe('#space');
    expect(title()).toBe('额度和连接');
  });

  it('can be made from where its absence is said', async () => {
    const { settings } = overviewOf();
    await open('step/write', new FakeServer(overviewOf({ settings: { ...settings, connected: false } as never })));
    expect(words()).toContain('还没有连接 Dropbox');
    press('去连接', inside());
    window.dispatchEvent(new Event('hashchange'));
    expect(title()).toBe('额度和连接');
    expect(words()).toContain('8 到 32 个小写字母和数字');
  });

  it('is not in order once Dropbox refuses its authorization', async () => {
    const revoked = { lastProviderError: 'CONNECTION_INVALID', lastProviderErrorTime: at(60_000) };
    const server = new FakeServer(overviewOf({ settings: { ...overviewOf().settings, ...revoked } as never }));
    await open('space', server);
    expect(words()).toContain('授权失效，要断开后重新连接');
    expect(words()).not.toContain('已连接');
    await open('step/write', server);
    press('去重新连接', inside());
    expect(window.location.hash).toBe('#space');
  });
});

describe('the windows of the steps', () => {
  it('say which files stayed in the trash and how many went back', async () => {
    const held = {
      namespace: 'tasks-copies',
      manifestId: 'sample-2',
      state: CleanupBatch_State.HELD,
      entryCount: 3,
      heldCount: 1,
      totalBytes: 1_500_000,
    };
    await open('step/trash', new FakeServer(overviewOf({ cleanupBatches: [held] })));
    expect(document.querySelector('main')?.textContent).toContain('1 个文件没能移回');
    expect(words()).not.toContain('现在是空的');
    expect(words()).toContain('有 1 个文件没能移回原处');
    expect(words()).toContain('1 个留在回收站，其余 2 个已移回');
    expect(words()).not.toContain('1.5 MB');
    expect(inside().querySelector('a[href$="/restore/tasks-copies:sample-2"]')?.textContent).toBe('移回');
  });

  it('say in words why a cleanup stopped, also when it was a request to Dropbox that kept failing', async () => {
    const failed = (manifestId: string, failureReason: string) => ({
      namespace: 'tasks-copies',
      manifestId,
      state: CleanupBatch_State.FAILED,
      entryCount: 3,
      totalBytes: 1_500_000,
      failureReason,
    });
    const batches = [failed('sample-2', 'connection_invalid'), failed('sample-3', 'root_changed')];
    await open('step/trash', new FakeServer(overviewOf({ cleanupBatches: batches })));
    expect(words()).toContain('Dropbox 授权失效');
    expect(words()).toContain('要留下的备份变了，全部没动');
    expect(words()).not.toContain('connection_invalid');
  });

  it('send only recoverable batches to Home for confirmation, without changing anything here', async () => {
    const overview = overviewOf();
    const batch = overview.cleanupBatches[0]!;
    const batches = [batch, { ...batch, manifestId: 'sample-2', state: CleanupBatch_State.PURGED }];
    const server = await open('step/trash', new FakeServer(overviewOf({ cleanupBatches: batches })));
    const links = [...inside().querySelectorAll('a')].filter((link) => link.textContent === '移回');
    expect(links).toHaveLength(1);
    expect(links[0]?.hostname).toMatch(/^home\./);
    expect(links[0]?.hash).toBe('#/apps/storage/restore/tasks-copies:sample-1');
    expect(words()).toContain('通行密钥');
    expect(server.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('show no day of deletion for what waits while the cleanup of its application is off', async () => {
    const overview = overviewOf();
    await open('step/trash', new FakeServer(overview));
    expect(inside().querySelector('[aria-label="接下来每天永久删除多少"]')).not.toBeNull();
    expect(words()).not.toContain('先不删');
    for (const each of overview.quota!.namespaces) each.cleanupEnabled = false;
    await open('step/trash', new FakeServer(overview));
    expect(inside().querySelector('[aria-label="接下来每天永久删除多少"]')).toBeNull();
    expect(words()).toContain('有 1 批先不删');
  });

  it('leaves cleanup off after a move until the owner explicitly switches it back on', async () => {
    const overview = overviewOf();
    const namespace = overview.quota!.namespaces.find((item) => item.name === 'namespaces/tasks-copies')!;
    namespace.cleanupEnabled = false;
    overview.cleanupBatches[0]!.state = CleanupBatch_State.RESTORED;
    const server = await open('step/trash', new FakeServer(overview));
    expect(inside().querySelector('a')).toBeNull();
    const toggle = inside().querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(toggle?.checked).toBe(false);
    expect(server.calls.some((call) => call.method === 'PATCH')).toBe(false);
    toggle?.click();
    await done();
    expect(server.calls.filter((call) => call.method === 'PATCH')).toEqual([
      {
        method: 'PATCH',
        path: '/api/v1/namespaces/tasks-copies?update_mask=cleanup_enabled',
        body: { cleanup_enabled: true },
      },
    ]);
  });

  it('show how far a scan has come without closing them', async () => {
    const server = await open('step/scan');
    press('重新核对', inside());
    await done();
    expect(words()).not.toContain('右上角');
    const objectScan = { ...server.overview.objectScan, state: ObjectScan_State.RUNNING, objectCount: 4321 };
    server.overview = overviewOf({ objectScan: objectScan as never });
    press('看进度', inside());
    await done();
    expect(words()).toContain('4,321 个文件');
  });

  it('say of a day without one good write that it failed, not that it went through later', async () => {
    const days = [dayOf('tasks-copies', 1, { objectCount: 0, writtenBytes: 0, failureCount: 4 })];
    const server = new FakeServer(overviewOf({ days }));
    await open('copy/tasks-copies/2026-10-02', server);
    expect(words()).toContain('4 次都没写成');
    expect(words()).not.toContain('之后重试');
    await open('day/2026-10-02', server);
    expect(words()).toContain('没写成 4 次');
    expect(words()).not.toContain('0 个');
  });

  it('give a drill that was not done yet no date', async () => {
    const waiting = { app: 'vps', namespace: 'vps-copies', drillState: Drill.WAITING, drillTime: at(0) };
    await open('step/drills', new FakeServer(overviewOf({ copies: [waiting] })));
    expect(words()).toContain('还没做过');
    expect(words()).not.toContain('10/3');
  });
});
