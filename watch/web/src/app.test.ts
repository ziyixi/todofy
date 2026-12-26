import { create } from '@ziyixi/proto/protobuf';
import type { ConfirmOptions } from '@ziyixi/ui-dom';
import { kitTrigger } from '@ziyixi/ui-dom/testing';
import { vi } from 'vitest';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';
import { Change_State, Change_SuppressionReason } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { FailureReason, Watch_State, WatchHealthSchema, WatchHealth_Outcome } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { BackupRestore_State, BackupRestoreSchema } from '@ziyixi/proto/common/backup/v1/backup_pb';
import { PreviewWatchResponseSchema } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { mountApp } from './app.ts';
import { button, buttons, change, FakeServer, mount, NOW, settle, until, watch } from './test/fakeServer.ts';

const text = (root: HTMLElement) => root.textContent ?? '';

/** The lines of every change by time (views/record.ts). */
const lines = (root: HTMLElement) => [...root.querySelectorAll<HTMLButtonElement>('button.pc-record')];

describe('every change by time', () => {
  it('lists the changes across watches; opening one reads it, with a request ID and the CSRF token', async () => {
    const server = new FakeServer(
      [watch('kettle')],
      [
        change('kettle', '0mvg000000000001'),
        change('kettle', '0mvg000000000002', { state: Change_State.ACKNOWLEDGED }),
        change('kettle', '0mvg000000000003', { state: Change_State.SUPPRESSED }),
        // Before the week shown.
        change('kettle', '0mvg000000000004', { detectTime: timestampFromMs(NOW - 9 * 24 * 3_600_000) }),
      ],
    );
    const root = await mount(server, '/?range=7d');
    expect(lines(root)).toHaveLength(2);
    expect(lines(root).map((line) => line.querySelector('.pc-record-kind')?.textContent)).toEqual(['没读', '']);
    expect(text(root)).toContain('新增 1 行，删除 1 行 · Price 80');
    button(root, '没读').click();
    await until(() => lines(root).length === 1);
    expect(window.location.search).toBe('?range=7d&show=new');
    lines(root)[0]?.click();
    const dialog = document.querySelector('dialog');
    expect(dialog?.querySelector('h2')?.textContent).toBe('Watch kettle');
    expect(dialog?.querySelectorAll('article.change')).toHaveLength(1);
    expect([...(dialog?.querySelectorAll('button') ?? [])].map(({ textContent }) => textContent)).not.toContain('已读');
    await until(() => server.mutations(':acknowledge').length === 1);
    const [ack] = server.mutations(':acknowledge');
    expect(ack?.headers['x-csrf-token']).toBe('1');
    expect(ack?.body?.['request_id']).toMatch(/^[0-9a-f-]{36}$/);
    // The line stays where it is, read.
    await until(() => lines(root)[0]?.querySelector('.pc-record-kind') === null);
    expect(lines(root)).toHaveLength(1);
  });

  it('都看过了 reads what the 没读 list of the time chosen holds, and 撤销 makes just those new again', async () => {
    const hours = (count: number) => ({ detectTime: timestampFromMs(NOW - count * 3_600_000) });
    const server = new FakeServer(
      [watch('kettle')],
      [
        change('kettle', '0mvg000000000005', hours(1)),
        change('kettle', '0mvg000000000004', { ...hours(2), state: Change_State.ACKNOWLEDGED }),
        change('kettle', '0mvg000000000003', hours(3)),
        change('kettle', '0mvg000000000007', { ...hours(4), state: Change_State.PENDING_CONFIRMATION }),
        change('kettle', '0mvg000000000002', { ...hours(5), state: Change_State.SUPPRESSED }),
        // Before the week shown.
        change('kettle', '0mvg000000000001', hours(9 * 24)),
      ],
    );
    const unread = () =>
      server.changes.filter(({ state }) => state === Change_State.CONFIRMED).map(({ name }) => name.at(-1));
    const root = await mount(server, '/?range=7d');
    expect(text(root)).not.toContain('都看过了');
    button(root, '没读').click();
    // Not before the lines of 没读 stand there.
    expect(button(root, '都看过了').disabled).toBe(true);
    await until(() => lines(root).length === 2 && !button(root, '都看过了').disabled);
    // Within the days shown, but nobody saw them: one found since, and one found before that was only now confirmed.
    server.changes.unshift(change('kettle', '0mvg000000000006', { detectTime: timestampFromMs(NOW) }));
    const late = server.changes.find(({ name }) => name.endsWith('7'));
    Object.assign(late ?? {}, { state: Change_State.CONFIRMED, resolveTime: timestampFromMs(NOW) });
    button(root, '都看过了').click();
    await until(() => (document.getElementById('toast')?.textContent ?? '').includes('2 处都算读过了'));
    expect(unread()).toEqual(['6', '7', '1']);
    await until(() => lines(root).length === 2);
    button(document.getElementById('toast') ?? document.body, '撤销').click();
    await until(() => lines(root).length === 4);
    expect(unread()).toEqual(['6', '5', '3', '7', '1']);
    expect(text(document.body)).toContain('已撤销');
  });

  it('lines of the time before wait for those of the time chosen, and are gone when these cannot be read', async () => {
    const old = { detectTime: timestampFromMs(NOW - 9 * 24 * 3_600_000) };
    const server = new FakeServer(
      [watch('kettle')],
      [change('kettle', '0mvg000000000002'), change('kettle', '0mvg000000000001', old)],
    );
    const root = await mount(server, '/?range=7d&show=new');
    expect([lines(root).length, button(root, '都看过了').disabled]).toEqual([1, false]);
    server.loseNextResponse = '/changes';
    button(root, '28 天').click();
    expect([lines(root).length, button(root, '都看过了').disabled]).toEqual([1, true]);
    await until(() => text(root).includes('网络异常'));
    expect([lines(root).length, buttons(root, '都看过了').length]).toEqual([0, 0]);
    button(root, '7 天').click();
    await until(() => lines(root).length === 1);
  });

  it('keeps the lines shown when only the next page of them cannot be read', async () => {
    const many = Array.from({ length: 23 }, (_, n) => change('kettle', `0mvg0000000001${String(n).padStart(2, '0')}`));
    const server = new FakeServer([watch('kettle')], many);
    const root = await mount(server, '/?range=7d');
    server.loseNextResponse = '/changes';
    button(root, '更多').click();
    await until(() => text(root).includes('网络异常'));
    expect(lines(root)).toHaveLength(20);
  });

  it('shows suppressed changes with their reason; ignoring a line updates the watch with the etag, and undo removes it', async () => {
    const server = new FakeServer(
      [watch('news')],
      [
        change('news', '0mvg000000000003', {
          state: Change_State.SUPPRESSED,
          suppressionReason: Change_SuppressionReason.BELOW_THRESHOLD,
          diffLines: [{ kind: 1, text: 'Visitors 121' }],
        }),
      ],
    );
    const root = await mount(server, '/?range=24h&show=noise');
    expect(text(root)).toContain('变化太小');
    lines(root)[0]?.click();
    button(document.querySelector('dialog') ?? document.body, '忽略这一行').click();
    await until(() => server.mutations().length === 1);
    const [update] = server.mutations();
    expect(update?.method).toBe('PATCH');
    expect(update?.path).toContain('update_mask=normalize.ignored_lines%2Cetag');
    expect(update?.body).toMatchObject({ etag: 'etag-news-1', normalize: { ignored_lines: ['Visitors 121'] } });
    expect(server.watches.get('watches/news')?.normalize?.ignoredLines).toEqual(['Visitors 121']);
    await until(() => (document.getElementById('toast')?.textContent ?? '').includes('撤销'));
    button(document.getElementById('toast') ?? document.body, '撤销').click();
    await until(() => server.mutations().length === 2);
    await until(() => (server.watches.get('watches/news')?.normalize?.ignoredLines ?? ['x']).length === 0);
  });
});

describe('adding a watch of a whole page', () => {
  it('previews on Enter, and reads an address typed without https:// as one with it', async () => {
    const server = new FakeServer();
    const asked: string[] = [];
    server.preview = ({ uri }) => {
      asked.push(uri);
      return create(PreviewWatchResponseSchema, { normalizedLines: ['Price 100'] });
    };
    const root = await mount(server, '/new/whole');
    type(root, 'input[type="url"]', 'shop.example.com/item');
    root.querySelector<HTMLFormElement>('form:has(input[type="url"])')?.requestSubmit();
    await until(() => text(root).includes('Price 100'));
    expect(asked).toEqual(['https://shop.example.com/item']);
    expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('https://shop.example.com/item');
  });

  it('keeps the name box while a preview ends under it', async () => {
    const server = new FakeServer();
    server.preview = () => create(PreviewWatchResponseSchema, { normalizedLines: ['Price 100'] });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://shop.example.com/')}`);
    button(root, '预览').click();
    const name = root.querySelector<HTMLInputElement>('input[name="displayName"]');
    name?.focus();
    await until(() => text(root).includes('Price 100'));
    expect(document.activeElement === name).toBe(true);
  });

  it('prefills the URL from the fragment (/new/whole#u=…), previews, and the block list builds selectors', async () => {
    const server = new FakeServer();
    server.preview = (draft) =>
      create(PreviewWatchResponseSchema, {
        fetch: {
          httpStatus: 200,
          mimeType: 'text/html',
          finalUri: draft.uri,
          charset: 'gbk',
          metaCharset: true,
          robotsAllowed: true,
        },
        blocks: [
          { selector: 'main > p:nth-of-type(1)', tag: 'p', text: 'Price 100', lineCount: 1, counted: true },
          { selector: 'aside#ads', tag: 'aside', text: 'Advertisement', lineCount: 1, counted: true },
        ],
        normalizedLines: (draft.source?.html?.excludeSelectors ?? []).includes('aside#ads')
          ? ['Price 100']
          : ['Price 100', 'Advertisement'],
      });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://shop.example.com/item?x=1')}`);
    expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe('https://shop.example.com/item?x=1');
    // Nothing is fetched until the owner taps 预览 (the link alone must not make the Worker request the URL).
    expect(server.mutations(':preview')).toEqual([]);
    button(root, '预览').click();
    await until(() => text(root).includes('gbk（来自 meta）'));
    // The fragment never reached the server: the preview carries the URL in its body.
    expect(server.calls.every((call) => !call.path.includes('shop.example.com'))).toBe(true);
    // The name is never taken from the URL (it goes into Tasks): the preview sends a neutral one and the box stays empty.
    expect(server.mutations(':preview')[0]?.body).toMatchObject({
      watch: { uri: 'https://shop.example.com/item?x=1', display_name: '新监视' },
    });
    const nameBox = () => root.querySelector<HTMLInputElement>('input[name="displayName"]');
    expect(nameBox()?.value).toBe('');
    button(root, '排除这些').click();
    const ads = [...root.querySelectorAll<HTMLButtonElement>('button.block')].find((node) =>
      (node.textContent ?? '').includes('Advertisement'),
    );
    ads?.click();
    await until(() => text(root).includes('将比较的内容（1 行'));
    expect(server.mutations(':preview').at(-1)?.body).toMatchObject({
      watch: { source: { html: { exclude_selectors: ['aside#ads'] } } },
    });
    expect(text(root)).toContain('排除 aside#ads');
    // Saving asks for the owner's name first, and nothing is created without one.
    button(root, '保存').click();
    await until(() => (document.getElementById('toast')?.textContent ?? '').includes('先填写名称'));
    const name = nameBox();
    if (name === null) throw new Error('no name box');
    expect(name.value).toBe('');
    expect(document.activeElement).toBe(name);
    expect(server.mutations().some((call) => call.method === 'POST' && call.path.startsWith('/api/v1/watches?'))).toBe(
      false,
    );
    name.value = '合成：水壶价格';
    name.dispatchEvent(new Event('input'));
    button(root, '保存').click();
    await until(() => window.location.pathname.startsWith('/watches/'));
    const created = server
      .mutations()
      .find((call) => call.method === 'POST' && call.path.startsWith('/api/v1/watches?'));
    expect(created?.body).toMatchObject({
      display_name: '合成：水壶价格',
      uri: 'https://shop.example.com/item?x=1',
      source: { html: { exclude_selectors: ['aside#ads'] } },
      check_interval_minutes: 360,
    });
  });

  it('shows a failed health gate as its reason, never as "no change"', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, {
        fetch: { httpStatus: 403, robotsAllowed: true },
        failure: FailureReason.CHALLENGE_PAGE,
      });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://blocked.example.com/')}`);
    button(root, '预览').click();
    await until(() => text(root).includes('被拦截（人机验证页面）'));
  });

  /** Types into a box of the page, as the owner does. */
  function type(root: HTMLElement, selector: string, value: string): void {
    const box = root.querySelector<HTMLInputElement>(selector);
    if (box === null) throw new Error(`no box ${selector}`);
    box.value = value;
    box.dispatchEvent(new Event('input'));
  }
  const creates = (server: FakeServer) => server.mutations('/api/v1/watches');

  it('describes an unsupported file in the whole-page preview', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, {
        fetch: { httpStatus: 200, robotsAllowed: true, mimeType: 'application/pdf' },
        failure: FailureReason.WRONG_CONTENT_TYPE,
      });
    const root = await mount(server, '/new/whole#u=https%3A%2F%2Fexample.com%2Fdocument');
    button(root, '预览').click();
    await until(() => text(root).includes('不是网页，是一个文件'));
    expect(text(root)).not.toContain('内容类型与来源不符');
  });

  it('offers the data source that reads what the address answered', async () => {
    const server = new FakeServer();
    const fetch = { httpStatus: 200, robotsAllowed: true, mimeType: 'application/atom+xml' };
    server.preview = ({ source }) =>
      create(PreviewWatchResponseSchema, {
        fetch,
        ...(source?.feed === undefined
          ? { failure: FailureReason.WRONG_CONTENT_TYPE }
          : { normalizedLines: ['Release 3'] }),
      });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://news.example.com/feed')}`);
    button(root, '预览').click();
    await until(() => text(root).includes('内容类型与来源不符'));
    button(root, '数据来源改成“订阅源”').click();
    await until(() => text(root).includes('Release 3'));
    expect(kitTrigger(root, '数据来源').textContent).toContain('订阅源');
    expect(text(root)).not.toContain('数据来源改成');
  });

  it('asks before it saves what could not be read', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, { fetch: { httpStatus: 404 }, failure: FailureReason.HTTP_ERROR });
    server.install();
    window.history.replaceState(null, '', `/new/whole#u=${encodeURIComponent('https://gone.example.com/')}`);
    const root = document.createElement('div');
    document.body.append(root);
    let agreed = false;
    const confirm = vi.fn<(question: ConfirmOptions) => Promise<boolean>>(() => Promise.resolve(agreed));
    await mountApp(root, { now: () => NOW, confirm, wait: () => new Promise(() => undefined) });
    button(root, '预览').click();
    await until(() => text(root).includes('网站返回错误（HTTP 404）'));
    type(root, 'input[name="displayName"]', '合成：公告');
    button(root, '保存').click();
    await until(() => confirm.mock.calls.length === 1);
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      title: '现在读不到，仍然保存？',
      body: '刚才预览：网站返回错误（HTTP 404）。',
    });
    await settle();
    expect(creates(server)).toHaveLength(0);
    agreed = true;
    button(root, '保存').click();
    await until(() => window.location.pathname.startsWith('/watches/'));
    expect(creates(server)).toHaveLength(1);
  });

  it('wants another preview once the address is another one, without what was picked on the first page', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, {
        fetch: { httpStatus: 200, robotsAllowed: true },
        blocks: [{ selector: 'main > p', tag: 'p', text: 'Price 100', lineCount: 1, counted: true }],
        normalizedLines: ['Price 100'],
      });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://one.example.com/')}`);
    button(root, '预览').click();
    await until(() => root.querySelector('button.block') !== null);
    root.querySelector<HTMLButtonElement>('button.block')?.click();
    await until(() => text(root).includes('只看 main > p') && !button(root, '保存').disabled);
    type(root, 'input[type="url"]', 'https://two.example.com/');
    expect(button(root, '保存').disabled).toBe(true);
    expect(text(root)).not.toContain('Price 100');
    type(root, 'input[name="displayName"]', '合成：第二页');
    expect(button(root, '保存').disabled).toBe(true);
    button(root, '预览').click();
    await until(() => !button(root, '保存').disabled);
    const body = server.mutations(':preview').at(-1)?.body;
    expect(body).toMatchObject({ watch: { uri: 'https://two.example.com/' } });
    expect(JSON.stringify(body)).not.toContain('main > p');
  });
});

describe('watches and health', () => {
  it('lists watches with their health; the health view has a row for each one that cannot be read, saying why', async () => {
    const failed = (failure: FailureReason, state: Watch_State = Watch_State.ACTIVE) =>
      ({
        state,
        health: create(WatchHealthSchema, {
          lastCheckTime: timestampFromMs(NOW - 60_000),
          lastOutcome: WatchHealth_Outcome.FAILED,
          lastFailure: failure,
          lastHttpStatus: failure === FailureReason.HTTP_ERROR ? 500 : 0,
          consecutiveFailureCount: 3,
        }),
      }) as const;
    const server = new FakeServer([
      watch('fine'),
      watch('broken', failed(FailureReason.HTTP_ERROR, Watch_State.BROKEN)),
      watch('blocked', failed(FailureReason.CHALLENGE_PAGE)),
      watch('spa', failed(FailureReason.JS_QUOTA_EXHAUSTED)),
      watch('counter', { health: { lastCheckTime: timestampFromMs(NOW), lastOutcome: WatchHealth_Outcome.FILTERED } }),
    ]);
    const root = await mount(server, '/watches');
    await until(() => root.querySelectorAll('article.watch').length === 5);
    // Only a visitor counter moved.
    expect(text(root)).toContain('检查：只有噪声');
    expect(text(root)).not.toContain('检查：有变化');
    expect(text(root)).toContain('网站返回错误（HTTP 500）');
    expect(text(root)).toContain('今日 JS 配额已用完');
    root.querySelector<HTMLAnchorElement>('nav a[href="/status"]')?.click();
    await until(() => root.querySelector('.pc-panel[aria-label="哪天没读到页面"]') !== null);
    const grid = root.querySelector('.pc-panel[aria-label="哪天没读到页面"]');
    expect(grid?.textContent).not.toContain('Watch fine');
    const said = [...(grid?.querySelectorAll('[aria-label]') ?? [])].map((mark) => mark.getAttribute('aria-label'));
    const today = (name: string) => said.filter((label) => label?.includes(name)).join(' ');
    expect(today('Watch broken')).toContain('网站返回错误（HTTP 500）');
    expect(today('Watch blocked')).toContain('被拦截');
    expect(today('Watch spa')).toContain('今日 JS 配额已用完');
    expect(root.querySelectorAll('article.watch')).toHaveLength(0);
  });

  it('shows the last backup; an empty store restores one and shows the restore and its verification', async () => {
    const server = new FakeServer([]);
    server.backup = { last: NOW - 3_600_000 };
    const root = await mount(server, '/status');
    await until(() => text(root).includes('1 小时前'));
    expect(root.querySelector('.pc-facts')?.textContent).toContain('备份 1 小时前');
    const input = root.querySelector<HTMLInputElement>('input[name="backup"]');
    if (input === null) throw new Error('no backup input');
    input.value = 'backups/2026-09-29T112300Z/';
    button(root, '从备份恢复').click();
    await until(() => text(root).includes('正在从 backups/2026-09-29T112300Z/ 恢复'));
    expect(server.mutations('/api/v1/backupStatus:restoreBackup')[0]?.body).toMatchObject({
      backup: 'backups/2026-09-29T112300Z/',
    });
    expect(root.querySelector('input[name="backup"]')).toBeNull();
    // The restore ended: its verification, table by table, and the evidence.
    server.restore = create(BackupRestoreSchema, {
      backup: 'backups/2026-09-29T112300Z/',
      state: BackupRestore_State.SUCCEEDED,
      endTime: timestampFromMs(NOW),
      tables: [{ table: 'watches', restoredRowCount: 3, expectedRowCount: 3 }],
      objects: { restoredCount: 4 },
    });
    root.querySelector<HTMLAnchorElement>('nav a[href="/watches"]')?.click();
    root.querySelector<HTMLAnchorElement>('nav a[href="/status"]')?.click();
    await until(() => text(root).includes('已从 backups/2026-09-29T112300Z/ 恢复'));
    expect(text(root)).toContain('watches 3 / 3 行');
    expect(text(root)).toContain('页面证据：恢复 4');
  });

  it('offers no restore while the store holds watches, and says when the backup failed', async () => {
    const server = new FakeServer([watch('kettle')]);
    server.backup = { failed: true };
    const root = await mount(server, '/status');
    await until(() => text(root).includes('上次失败，稍后自动重试'));
    expect(root.querySelector('section.restore')).toBeNull();
  });

  it("a watch's page pauses with its etag and refuses a stale save by loading the latest", async () => {
    const server = new FakeServer([watch('kettle')]);
    const root = await mount(server, '/watches/kettle');
    await until(() => text(root).includes('Watch kettle'));
    button(root, '暂停').click();
    await until(() => server.watches.get('watches/kettle')?.state === Watch_State.PAUSED);
    expect(server.mutations(':pause')[0]?.body).toMatchObject({ etag: 'etag-kettle-1' });
    await until(() => text(root).includes('恢复'));
    // Another tab changes the watch; this page's save carries the old etag.
    const stored = server.watches.get('watches/kettle');
    if (stored !== undefined) server.watches.set('watches/kettle', { ...stored, etag: 'etag-elsewhere' });
    button(root, '保存设置').click();
    await until(() => (document.getElementById('toast')?.textContent ?? '').includes('已在别处修改'));
  });
});

describe('the shell', () => {
  it("wears the 阅读 suite's bar with 添加 as an action in it, and names the browser tab", async () => {
    const root = await mount(new FakeServer([watch('kettle')], []), '/status');
    expect(root.querySelector('.pc-appbar .pc-switcher-button')?.getAttribute('aria-label')).toBe('阅读，切换应用');
    expect(root.querySelector('.pc-tabs a[aria-current="page"]')?.textContent).toBe('网页监视');
    const pages = [...root.querySelectorAll<HTMLAnchorElement>('.pc-subtabs a')];
    expect(pages.map((a) => [a.textContent, a.getAttribute('href'), a.getAttribute('aria-current')])).toEqual([
      ['变化', '/', null],
      ['监视', '/watches', null],
      ['运行', '/status', 'page'],
    ]);
    expect(root.querySelector('.pc-appbar-end a.add')?.getAttribute('href')).toBe('/new');
    expect(document.title).toBe('运行 · 网页监视 · 阅读');
  });
});
