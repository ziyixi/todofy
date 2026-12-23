/**
 * The UI's guarantees found missing in review, against the fake owner API: a shared link never fetches by itself;
 * a create whose response was lost lands on the watch the first request made; the settings form keeps what it does
 * not show and saves only what it edits; every ignored line can be taken back on the watch's page; and the preview and
 * the diff read well with a screen reader. Synthetic data only.
 */
import { create } from '@ziyixi/proto/protobuf';
import { vi } from 'vitest';
import { chooseOption, kitTrigger, openOptions } from '@ziyixi/ui-dom/testing';
import { Change_State, Change_SuppressionReason } from '@ziyixi/proto/watch/ui/v1/change_pb';
import { Watch_Fetcher, Watch_NotifyPolicy, WatchSchema } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { PreviewWatchResponseSchema } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { mountApp } from './app.ts';
import { draftOf, emptyDraft, watchOf } from './settings.ts';
import { button, buttons, change, FakeServer, mount, NOW, settle, until, watch } from './test/fakeServer.ts';

const text = (root: HTMLElement) => root.textContent ?? '';

describe('the link that carries a URL (/new/whole#u=<url>)', () => {
  it('fills the box and shows the host, previews nothing until 预览 is tapped, and clears the fragment', async () => {
    const server = new FakeServer();
    const root = await mount(
      server,
      `/new/whole#u=${encodeURIComponent('https://tracker.example.com/beacon?id=owner')}`,
    );
    for (let i = 0; i < 20; i += 1) await settle();
    expect(root.querySelector<HTMLInputElement>('input[type="url"]')?.value).toBe(
      'https://tracker.example.com/beacon?id=owner',
    );
    expect(root.querySelector('.shared strong')?.textContent).toBe('tracker.example.com');
    expect(server.mutations(':preview')).toEqual([]);
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/new/whole');
  });
});

describe('saving a new watch', () => {
  it('a create whose response was lost is repeated with the same request_id and lands on the watch it made', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, {
        fetch: { httpStatus: 200, robotsAllowed: true },
        normalizedLines: ['Price 100'],
      });
    const root = await mount(server, '/new/whole');
    const uri = root.querySelector<HTMLInputElement>('input[type="url"]');
    if (uri === null) throw new Error('no url box');
    uri.value = 'https://shop.example.com/item';
    uri.dispatchEvent(new Event('input'));
    button(root, '预览').click();
    await until(() => text(root).includes('将比较的内容'));
    const name = root.querySelector<HTMLInputElement>('input[name="displayName"]');
    if (name === null) throw new Error('no name box');
    name.value = '合成：水壶';
    name.dispatchEvent(new Event('input'));
    server.loseNextResponse = '/api/v1/watches';
    button(root, '保存').click();
    await until(() => window.location.pathname.startsWith('/watches/w'));
    const creates = server
      .mutations()
      .filter((call) => call.method === 'POST' && (call.path.split('?')[0] ?? '') === '/api/v1/watches');
    expect(creates).toHaveLength(2);
    expect(new Set(creates.map((call) => new URLSearchParams(call.path.split('?')[1]).get('request_id'))).size).toBe(1);
    expect([...server.watches.keys()]).toEqual([`watches${window.location.pathname.slice('/watches'.length)}`]);
  });
});

describe('the settings form', () => {
  it('preserves a Dots watch intent and NONE notifications when saving unrelated settings', () => {
    const stored = watch('dots', { intent: 'Tell me about releases.', notifyPolicy: Watch_NotifyPolicy.NONE });
    const draft = draftOf(stored);
    draft.displayName = 'Releases';
    const saved = watchOf(draft);
    expect(saved.intent).toBe(stored.intent);
    expect(saved.notifyPolicy).toBe(Watch_NotifyPolicy.NONE);
  });

  it('saves a new watch for the change list and the brief only, and keeps a stored digest or urgent choice', () => {
    const fresh = emptyDraft('https://example.com/page');
    expect(watchOf(fresh).notifyPolicy).toBe(Watch_NotifyPolicy.NONE);
    expect(watchOf({ ...fresh, digest: true }).notifyPolicy).toBe(Watch_NotifyPolicy.DIGEST);
    expect(watchOf({ ...fresh, digest: true, urgent: true }).notifyPolicy).toBe(Watch_NotifyPolicy.URGENT);
    for (const policy of [Watch_NotifyPolicy.DIGEST, Watch_NotifyPolicy.UNSPECIFIED]) {
      expect(watchOf(draftOf(watch('digest', { notifyPolicy: policy }))).notifyPolicy).toBe(Watch_NotifyPolicy.DIGEST);
    }
    expect(watchOf(draftOf(watch('urgent', { notifyPolicy: Watch_NotifyPolicy.URGENT }))).notifyPolicy).toBe(
      Watch_NotifyPolicy.URGENT,
    );
  });

  it('keeps browser capture selected through an unrelated settings save', () => {
    const stored = watch('browser', { fetcher: Watch_Fetcher.BROWSER });
    const draft = draftOf(stored);
    draft.displayName = 'Release page';
    expect(watchOf(draft).fetcher).toBe(Watch_Fetcher.BROWSER);
  });

  it('saves one browser capture choice with an allowed interval', async () => {
    const server = new FakeServer([watch('news', { checkIntervalMinutes: 60 })]);
    const root = await mount(server, '/watches/news');
    chooseOption(root, '抓取方式', '浏览器（文字和截图）');
    const interval = kitTrigger(root, '检查频率');
    expect(interval.getAttribute('aria-label')).toBe('检查频率：每 6 小时');
    interval.click();
    const intervals = openOptions();
    expect(intervals[0]).toBe('每 6 小时');
    expect(intervals).not.toContain('每小时');
    interval.click();
    button(root, '保存设置').click();
    await until(() => server.mutations().length === 1);
    const [save] = server.mutations();
    expect(save?.path).toContain('fetcher');
    expect(save?.body).toMatchObject({ fetcher: 'browser', check_interval_minutes: 360 });
    await until(() => server.watches.get('watches/news')?.fetcher === Watch_Fetcher.BROWSER);
  });

  const stored = create(WatchSchema, {
    name: 'watches/kettle',
    etag: 'etag-kettle-1',
    displayName: 'Kettle',
    uri: 'https://shop.example.com/kettle',
    source: { html: { keepLandmarks: true } },
    normalize: { maskNumbers: true, disableDefaultMasks: true, ignoredLines: ['x'] },
    stability: { confirmDelayMinutes: 60 },
    trigger: { anyChange: { minChangedLines: 2, minChangedPercent: 10 } },
    ai: { intent: 'price drops only' },
  });

  it('keeps every field it does not show through a round trip', () => {
    const saved = watchOf(draftOf(stored));
    expect({
      maskNumbers: saved.normalize?.maskNumbers,
      disableDefaultMasks: saved.normalize?.disableDefaultMasks,
      confirmDelayMinutes: saved.stability?.confirmDelayMinutes,
      keepLandmarks: saved.source?.html?.keepLandmarks,
      minChangedPercent: saved.trigger?.anyChange?.minChangedPercent,
      intent: saved.ai?.intent,
    }).toEqual({
      maskNumbers: true,
      disableDefaultMasks: true,
      confirmDelayMinutes: 60,
      keepLandmarks: true,
      minChangedPercent: 10,
      intent: 'price drops only',
    });
  });

  it('saves with an update_mask of what it edits (never the ignored lines), and offers the masks and landmarks', async () => {
    const server = new FakeServer([watch('kettle', { ...stored, health: undefined })]);
    const root = await mount(server, '/watches/kettle');
    await until(() => text(root).includes('保存设置'));
    for (const label of ['数字也遮盖', '关闭默认遮盖', '导航、页眉和页脚也算']) expect(text(root)).toContain(label);
    // Another tab ignored a line meanwhile; the form's save must not write its stale copy back.
    const current = server.watches.get('watches/kettle');
    if (current?.normalize !== undefined) current.normalize.ignoredLines = ['x', 'y'];
    button(root, '保存设置').click();
    await until(() => server.mutations().length === 1);
    const [save] = server.mutations();
    const mask = new URLSearchParams(save?.path.split('?')[1]).get('update_mask')?.split(',') ?? [];
    expect(mask).toEqual(
      expect.arrayContaining([
        'display_name',
        'source',
        'trigger',
        'normalize.mask_numbers',
        'stability.skip_confirmation',
        'etag',
      ]),
    );
    expect(mask).not.toContain('normalize.ignored_lines');
    expect(mask).not.toContain('normalize');
    const after = server.watches.get('watches/kettle');
    expect(after?.normalize?.ignoredLines).toEqual(['x', 'y']);
    expect(after?.stability?.confirmDelayMinutes).toBe(60);
    expect(after?.trigger?.anyChange?.minChangedPercent).toBe(10);
  });
});

describe('ignored lines', () => {
  it("after ignoring two lines, each one can be taken back on the watch's page", async () => {
    const server = new FakeServer(
      [watch('news')],
      [
        change('news', '0mvg000000000003', {
          state: Change_State.SUPPRESSED,
          suppressionReason: Change_SuppressionReason.BELOW_THRESHOLD,
          diffLines: [
            { kind: 1, text: 'Visitors 121' },
            { kind: 1, text: 'Weather sunny' },
          ],
        }),
      ],
    );
    const root = await mount(server, '/?range=24h&show=noise');
    root.querySelector<HTMLButtonElement>('button.pc-record')?.click();
    const opened = document.querySelector('dialog') ?? document.body;
    expect(buttons(opened, '忽略这一行')).toHaveLength(2);
    buttons(opened, '忽略这一行')[0]?.click();
    // The first line can be taken back in the window too.
    await until(() => buttons(opened, '取消忽略').length === 1);
    button(opened, '忽略这一行').click();
    await until(() => server.mutations().length === 2);
    expect(server.watches.get('watches/news')?.normalize?.ignoredLines).toEqual(['Visitors 121', 'Weather sunny']);
    // The toast's 撤销 is gone for the first line; the watch's page lists both, each with 取消忽略.
    document.querySelector('dialog')?.close();
    window.history.replaceState(null, '', '/watches/news');
    root.replaceChildren();
    await mountApp(root, { now: () => NOW, confirm: () => Promise.resolve(true), wait: settle });
    await until(() => root.querySelectorAll('ul.ignored li').length === 2);
    const first = [...root.querySelectorAll('ul.ignored li')].find((li) =>
      (li.textContent ?? '').includes('Visitors 121'),
    );
    if (first === undefined) throw new Error('no ignored line');
    button(first, '取消忽略').click();
    await until(() => (server.watches.get('watches/news')?.normalize?.ignoredLines ?? []).length === 1);
    expect(server.watches.get('watches/news')?.normalize?.ignoredLines).toEqual(['Weather sunny']);
    const [undo] = server.mutations().slice(-1);
    expect(undo?.path).toContain('update_mask=normalize.ignored_lines%2Cetag');
    // Its own suppressed change offers 取消忽略 on a line that is still ignored.
    await until(() => buttons(root, '取消忽略').length >= 2);
    const sunny = [...root.querySelectorAll('ul.diff li')].find((li) =>
      (li.textContent ?? '').includes('Weather sunny'),
    );
    expect(sunny?.querySelector('button')?.textContent).toBe('取消忽略');
  });
});

describe('accessibility', () => {
  it("diff lines say 新增 or 删除 in words, and each line's button names its line", async () => {
    const server = new FakeServer(
      [watch('news')],
      [
        change('news', '0mvg000000000004', {
          state: Change_State.SUPPRESSED,
          suppressionReason: Change_SuppressionReason.BELOW_THRESHOLD,
        }),
      ],
    );
    const root = await mount(server, '/watches/news');
    await until(() => root.querySelectorAll('ul.diff li').length === 2);
    const [removed, added] = [...root.querySelectorAll('ul.diff li')];
    expect(removed?.querySelector('.visually-hidden')?.textContent).toBe('删除：');
    expect(added?.querySelector('.visually-hidden')?.textContent).toBe('新增：');
    expect(added?.querySelector('.sign')?.getAttribute('aria-hidden')).toBe('true');
    expect(added?.querySelector('.sign')?.hasAttribute('aria-label')).toBe(false);
    expect(added?.querySelector('button')?.getAttribute('aria-label')).toBe('忽略这一行：Price 80');
  });

  it('the preview is not a live region; a short status line says what it will compare', async () => {
    const server = new FakeServer();
    server.preview = () =>
      create(PreviewWatchResponseSchema, {
        fetch: { httpStatus: 200, robotsAllowed: true },
        blocks: [{ selector: 'nav', tag: 'nav', text: 'Menu', lineCount: 1, counted: false, landmark: true }],
        normalizedLines: ['Price 100', 'Stock 3'],
      });
    const root = await mount(server, `/new/whole#u=${encodeURIComponent('https://shop.example.com/item')}`);
    button(root, '预览').click();
    await until(() => text(root).includes('将比较的内容'));
    expect(root.querySelector('section.preview')?.hasAttribute('aria-live')).toBe(false);
    expect(root.querySelector('[role="status"]')?.textContent).toBe('将比较 2 行，已选 0 个区块');
    // A landmark block says that it does not count unless picked.
    expect(root.querySelector('button.block.landmark .note')?.textContent).toBe('导航/页眉区，默认不计入');
  });
});

describe('the search among the watches', () => {
  it('opens the filtered list from an encoded search in the address', async () => {
    const fake = new FakeServer([watch('news', { displayName: 'Work & news' }), watch('other')]);
    const root = await mount(fake, '/watches?q=Work+%26+news');
    expect(root.querySelector<HTMLInputElement>('input[type="search"]')?.value).toBe('Work & news');
    expect([...root.querySelectorAll('.watch-name')].map((item) => item.textContent)).toEqual(['Work & news']);
  });
  it('restores the search and only scrolls once the filtered list has returned', async () => {
    const server = new FakeServer([watch('garden', { displayName: '花园 A&B' }), watch('water')]);
    const root = await mount(server, '/watches');
    const get = () => root.querySelector<HTMLInputElement>('input[type="search"]');
    const scroll = vi.fn(() => {
      expect(root.querySelector('.watch-name')?.textContent).toBe('花园 A&B');
    });
    vi.stubGlobal('scrollTo', scroll);
    vi.stubGlobal('scrollY', 2572);
    const length = window.history.length;
    const box = get()!;
    box.value = '花园 A&B';
    box.dispatchEvent(new Event('input'));
    await until(() => root.querySelectorAll('.watch-name').length === 1);
    expect(new URLSearchParams(window.location.search).get('q')).toBe(box.value);
    expect(window.history.length).toBe(length);
    root.querySelector<HTMLAnchorElement>('.watch-name')?.click();
    await until(
      () => window.location.pathname === '/watches/garden' && root.querySelector('input[name="displayName"]') !== null,
    );
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.slow = (path) => (path.includes('filter=') ? slow : Promise.resolve());
    window.history.back();
    await until(() => window.location.pathname === '/watches' && get() !== null);
    expect(get()?.value).toBe('花园 A&B');
    expect(scroll).not.toHaveBeenCalled();
    release();
    await until(() => root.querySelectorAll('.watch-name').length === 1);
    expect(scroll).toHaveBeenCalledWith(0, 2572);
    const restored = get()!;
    restored.value = '';
    restored.dispatchEvent(new Event('input'));
    expect(window.location.search).toBe('');
    await until(() => root.querySelectorAll('.watch-name').length === 2);
  });

  it('shows what the box says, whichever answer comes last', async () => {
    const server = new FakeServer([
      watch('library', { displayName: '图书馆' }),
      watch('kettle', { displayName: '水壶' }),
    ]);
    const root = await mount(server, '/watches');
    let answer: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      answer = resolve;
    });
    server.slow = (path) => (path.includes(encodeURIComponent('图书馆')) ? slow : Promise.resolve());
    const box = root.querySelector<HTMLInputElement>('input[type="search"]');
    const type = async (words: string) => {
      if (box === null) throw new Error('no search box');
      box.value = words;
      box.dispatchEvent(new Event('input'));
      await until(() => server.calls.some(({ path }) => path.includes(encodeURIComponent(words))));
    };
    const shown = () => [...root.querySelectorAll('.watch-name')].map((name) => name.textContent);
    await type('图书馆');
    await type('水壶');
    await until(() => shown().length === 1);
    answer();
    await settle();
    await settle();
    expect(shown()).toEqual(['水壶']);
  });
});

describe('returning to a tab', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  async function open(path: string) {
    const server = new FakeServer([watch('news')]);
    let now = Date.parse('2026-10-01T15:59:30Z');
    const root = await mount(server, path, undefined, () => now);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const show = async (ms: number, visible = true) => {
      now += ms;
      visibility.mockReturnValue(visible ? 'visible' : 'hidden');
      document.dispatchEvent(new Event('visibilitychange'));
      await settle();
    };
    return { root, server, show };
  }

  it.each(['/', '/watches', '/status', '/watches/news'])(
    'updates %s when the local day changes or data grows old',
    async (path) => {
      const { server, show } = await open(path);
      const initial = server.calls.length;
      await show(1000);
      await show(60000, false);
      expect(server.calls).toHaveLength(initial);
      await show(0);
      await until(() => server.calls.length > initial);
      await settle();
      const noon = server.calls.length;
      await show(1000);
      expect(server.calls).toHaveLength(noon);
      await show(10 * 60000);
      await until(() => server.calls.length > noon);
    },
  );

  it.each(['/new', '/new/whole', '/watches/news'])('leaves an unfinished form on %s alone', async (path) => {
    const { root, server, show } = await open(path);
    const field = root.querySelector<HTMLInputElement>(
      path === '/watches/news' ? 'input[name="displayName"]' : 'input[type="url"]',
    )!;
    field.value = 'https://synthetic.example/new';
    field.dispatchEvent(new Event('input', { bubbles: true }));
    const initial = server.calls.length;
    await show(24 * 60 * 60000);
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('https://synthetic.example/new');
    expect(server.calls).toHaveLength(initial);
  });
});
