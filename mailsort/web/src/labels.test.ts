/** Fixed priority rows and the one-time setup, against the shared API transcoder. */
import { Label_GmailState } from '@ziyixi/proto/mailsort/ui/v2/label_pb';
import { create } from '@ziyixi/proto/protobuf';
import {
  LabelCountSchema,
  Mode,
  UnreadClassification_State,
  UnreadClassificationSchema,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { mountApp, type Host } from './app.ts';
import { example, FakeServer, label, NOW, settle } from './test/fakeServer.ts';

const asked = vi.fn(() => Promise.resolve(true));
const host: Host = { now: () => NOW, confirm: asked };

async function open(server: FakeServer, settleUi = true): Promise<HTMLElement> {
  server.install();
  window.history.replaceState(null, '', '/labels');
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root, host);
  if (settleUi) await settle();
  return root;
}

function button(root: ParentNode, text: string): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].find((node) => node.textContent === text);
  if (found === undefined) throw new Error(`no button ${text}`);
  return found;
}

function row(root: ParentNode, name: string): HTMLElement {
  const found = [...root.querySelectorAll<HTMLElement>('.priority-row')].find(
    (node) => node.querySelector('.leaf-name')?.textContent === name,
  );
  if (found === undefined) throw new Error(`no row ${name}`);
  return found;
}

function expand(root: ParentNode, name: string): HTMLElement {
  const found = row(root, name);
  found.querySelector<HTMLButtonElement>('.leaf-main')?.click();
  return found;
}

describe('fixed priorities', () => {
  it('renders exactly four rows in urgency order with fixed inbox policy and no policy controls', async () => {
    const server = new FakeServer();
    server.labels.reverse();
    server.report = [create(LabelCountSchema, { label: 'labels/p1', autoCount: 12 })];
    const root = await open(server);
    expect(root.querySelector('h1')?.textContent).toBe('分级');
    expect([...root.querySelectorAll('.leaf-name')].map((node) => node.textContent)).toEqual(['P1', 'P2', 'P3', 'P4']);
    expect(row(root, 'P1').textContent).toContain('下次看收件箱就应看到 · 留在收件箱');
    expect(row(root, 'P1').textContent).toContain('7 天 12 封');
    expect(row(root, 'P2').textContent).toContain('两三天内值得看 · 自动归档');
    expect(row(root, 'P3').textContent).toContain('周末集中看 · 自动归档');
    expect(row(root, 'P4').textContent).toContain('保留备查 · 自动归档');
    for (const name of ['P1', 'P2', 'P3', 'P4']) expand(root, name);
    expect(root.querySelectorAll('input, textarea, select')).toHaveLength(0);
    expect(root.textContent).not.toMatch(/新标签|改名|可信|钓鱼|敏感|高级|删除标签/);
    expect(root.textContent).toContain('保持原有已读、未读状态');
    expect(root.textContent).toContain('自动处理最近 48 小时的 Inbox 未分类邮件');
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
    expect(server.calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
    expect(server.calls.map((call) => call.path)).toEqual([
      '/api/v2/serviceStatus',
      '/api/v2/labels?page_size=50',
      '/api/v2/labelReport',
    ]);
  });

  it('keeps four policies visible before setup, and when reports fail', async () => {
    const server = new FakeServer();
    server.labels = [label('old', 'Old topic')];
    server.reportFails = true;
    const root = await open(server);
    expect(root.querySelectorAll('.priority-row')).toHaveLength(4);
    expect(root.textContent).not.toContain('Old topic');
    expect([...root.querySelectorAll('.priority-row .meta')].map((node) => node.textContent)).toEqual(
      Array<string>(4).fill('等待初始化'),
    );
    expect(root.querySelector('.leaf-count:not([hidden])')).toBeNull();
  });

  it('refreshes zero-to-three badges in place without closing details or moving focus', async () => {
    const server = new FakeServer();
    server.report = [];
    const root = await open(server);
    const p2 = expand(root, 'P2');
    const detail = p2.querySelector('.detail');
    const main = p2.querySelector('.leaf-main');
    const badge = p2.querySelector<HTMLElement>('.leaf-count');
    expect(badge?.hidden).toBe(true);
    server.report = [create(LabelCountSchema, { label: 'labels/p2', autoCount: 3 })];
    const refresh = button(root, '刷新进度');
    refresh.focus();
    refresh.click();
    await settle();
    expect(row(root, 'P2')).toBe(p2);
    expect(p2.querySelector('.detail')).toBe(detail);
    expect(p2.querySelector('.leaf-main')).toBe(main);
    expect(main?.getAttribute('aria-expanded')).toBe('true');
    expect(p2.querySelector('.leaf-count')).toBe(badge);
    expect(badge?.textContent).toBe('7 天 3 封');
    expect(badge?.hidden).toBe(false);
    expect(document.activeElement).toBe(refresh);
    expect(server.calls.filter((call) => call.path === '/api/v2/labelReport')).toHaveLength(2);
    expect(server.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('refreshes badges on the existing active-batch timer without navigation', async () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const server = new FakeServer();
    server.settings = { ...server.settings, effectiveMode: Mode.LIVE, mode: Mode.LIVE };
    server.status = { writeScope: true };
    server.report = [];
    server.unreadClassification = create(UnreadClassificationSchema, {
      name: 'unreadClassification',
      state: UnreadClassification_State.RUNNING,
      totalCount: 100,
      pendingCount: 100,
    });
    const root = await open(server, false);
    const p2 = expand(root, 'P2');
    const main = p2.querySelector<HTMLButtonElement>('.leaf-main');
    const detail = p2.querySelector('.detail');
    main?.focus();
    server.report = [create(LabelCountSchema, { label: 'labels/p2', autoCount: 3 })];
    server.unreadClassification = create(UnreadClassificationSchema, {
      name: 'unreadClassification',
      state: UnreadClassification_State.COMPLETED,
      totalCount: 100,
      appliedCount: 3,
      unchangedCount: 97,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(window.location.pathname).toBe('/labels');
    expect(row(root, 'P2')).toBe(p2);
    expect(p2.querySelector('.detail')).toBe(detail);
    expect(main?.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(main);
    expect(p2.querySelector('.leaf-count')?.textContent).toBe('7 天 3 封');
    expect(root.querySelector('.unread-progress')?.textContent).toContain('重判未变 97');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(server.calls.filter((call) => call.path === '/api/v2/labelReport')).toHaveLength(2);
    expect(server.calls.filter((call) => call.path === '/api/v2/serviceStatus')).toHaveLength(2);
  });

  it('keeps fresh progress when only the badge report fails, and clears the stale-count hint on recovery', async () => {
    const server = new FakeServer();
    server.report = [create(LabelCountSchema, { label: 'labels/p2', autoCount: 2 })];
    const root = await open(server);
    server.reportFails = true;
    server.unreadClassification = create(UnreadClassificationSchema, {
      name: 'unreadClassification',
      state: UnreadClassification_State.COMPLETED,
      totalCount: 3,
      appliedCount: 3,
    });
    button(root, '刷新进度').click();
    await settle();
    expect(root.querySelector('.unread-progress')?.textContent).toContain('已改标 3');
    expect(row(root, 'P2').querySelector('.leaf-count')?.textContent).toBe('7 天 2 封');
    expect(root.querySelector<HTMLElement>('.label-count-hint')?.hidden).toBe(false);
    expect(root.querySelector('.label-count-hint')?.textContent).toContain('分级数量未刷新');
    expect(root.querySelector('.unread-progress')?.textContent).not.toContain('状态读取失败');
    server.reportFails = false;
    server.report = [create(LabelCountSchema, { label: 'labels/p2', autoCount: 3 })];
    button(root, '刷新进度').click();
    await settle();
    expect(row(root, 'P2').querySelector('.leaf-count')?.textContent).toBe('7 天 3 封');
    expect(root.querySelector<HTMLElement>('.label-count-hint')?.hidden).toBe(true);
  });

  it('loads historical examples only on request and keeps them read-only across folding', async () => {
    const server = new FakeServer();
    server.labels[1]!.exampleCount = 2;
    server.examples = [example('e1', 'p2', '应在两天内回复的合成邮件'), example('e2', 'p2')];
    const root = await open(server);
    const p2 = expand(root, 'P2');
    expect(p2.querySelector('h3')?.textContent).toBe('历史例子 2');
    expect(server.calls.some((call) => call.path.startsWith('/api/v2/examples'))).toBe(false);
    button(p2, '查看').click();
    await settle();
    expect(server.calls.find((call) => call.path.startsWith('/api/v2/examples'))?.path).toContain('label=labels%2Fp2');
    expect(p2.querySelectorAll('.example-list li')).toHaveLength(2);
    expect(p2.querySelector('.example-list button')).toBeNull();
    expect(p2.textContent).toContain('不用于当前 Claude 分级');
    expect(server.calls.every((call) => call.method === 'GET')).toBe(true);
    expect(p2.querySelector('h3')?.textContent).toBe('历史例子 2');
    expand(root, 'P2');
    expand(root, 'P2');
    expect(p2.querySelector('h3')?.textContent).toBe('历史例子 2');
    expect(
      server.calls.filter((call) => call.method === 'GET' && call.path.startsWith('/api/v2/examples')),
    ).toHaveLength(1);
  });

  it('pages through historical examples with 再看 50 个 and shows a toast when loading fails', async () => {
    const server = new FakeServer();
    server.labels[1]!.exampleCount = 52;
    server.labels[2]!.exampleCount = 1;
    server.examples = Array.from({ length: 52 }, (_, index) => example(`e${String(index + 1)}`, 'p2'));
    const root = await open(server);
    const p2 = expand(root, 'P2');
    button(p2, '查看').click();
    await settle();
    expect(p2.querySelectorAll('.example-list li')).toHaveLength(50);
    const moreBtn = button(p2, '再看 50 个');
    moreBtn.click();
    await settle();
    expect(p2.querySelectorAll('.example-list li')).toHaveLength(52);
    expect([...p2.querySelectorAll('button')].some((node) => node.textContent === '再看 50 个')).toBe(false);

    // Error toast when loading historical examples fails
    const p3 = expand(root, 'P3');
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { code: 503, status: 'UNAVAILABLE', message: 'busy' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    button(p3, '查看').click();
    await settle();
    expect(root.querySelector('#toast')?.textContent).toContain('请求失败');
  });
});

describe('priority setup', () => {
  it('explains the exact action before starting and hides setup on completion', async () => {
    const server = new FakeServer();
    server.labels = [label('old', 'Old topic')];
    const originalSettings = { ...server.settings };
    const root = await open(server);
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(false);
    expect(root.textContent).toContain('已有邮件不会删除，收件箱位置和未读状态不变');
    expect(root.textContent).toContain('移除本应用的旧 Gmail 分类标签及旧学习记录');
    expect(server.calls.some((call) => call.path.endsWith(':initializePriorities'))).toBe(false);
    const start = button(root, '启用 P1–P4 分级');
    start.click();
    start.click();
    await settle();
    const calls = server.calls.filter((call) => call.path.endsWith(':initializePriorities'));
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.body?.['request_id'])).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0]?.headers['x-csrf-token']).toBe('1');
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
    expect(root.textContent).toContain('P1、P2、P3、P4 已启用');
    expect(server.settings).toEqual(originalSettings);
    expect(asked).not.toHaveBeenCalled();
  });

  it('continues bounded partial setup only after another click, with a fresh action ID', async () => {
    const server = new FakeServer();
    server.labels = [];
    server.initializeIncompleteRounds = 1;
    const root = await open(server);
    button(root, '启用 P1–P4 分级').click();
    await settle();
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(false);
    expect(root.textContent).toContain('本批设置已完成');
    expect(row(root, 'P4').textContent).toContain('等待初始化');
    expect(server.calls.filter((call) => call.path.endsWith(':initializePriorities'))).toHaveLength(1);
    button(root, '继续设置').click();
    await settle();
    const calls = server.calls.filter((call) => call.path.endsWith(':initializePriorities'));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body?.['request_id']).not.toBe(calls[1]?.body?.['request_id']);
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
  });

  it('keeps setup available after reload when four linked labels still await final completion', async () => {
    const server = new FakeServer();
    server.initializationCompleted = false;
    const root = await open(server);
    expect(server.labels.every((label) => label.gmailState === Label_GmailState.LINKED)).toBe(true);
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(false);
    expect(server.calls.filter((call) => call.path === '/api/v2/serviceStatus')).toHaveLength(1);
    const reloaded = await open(server);
    expect(reloaded.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(false);
    button(reloaded, '启用 P1–P4 分级').click();
    await settle();
    expect(server.initializationCompleted).toBe(true);
    expect(reloaded.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
    const completed = await open(server);
    expect(completed.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
  });

  it('offers setup if an existing P1 policy is wrong or a Gmail label is missing', async () => {
    const server = new FakeServer();
    server.labels[0]!.keepInInbox = false;
    server.labels[3]!.gmailState = Label_GmailState.MISSING;
    const root = await open(server);
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(false);
    expect(row(root, 'P1').textContent).toContain('留在收件箱');
    expect(row(root, 'P4').textContent).toContain('Gmail 标签待恢复');
  });

  it('retries a lost setup response with the same request ID', async () => {
    const server = new FakeServer();
    server.labels = [];
    const root = await open(server);
    const fetcher = globalThis.fetch;
    let lost = false;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const response = await fetcher(url, init);
      if (!lost && url.endsWith(':initializePriorities')) {
        lost = true;
        throw new TypeError('lost response');
      }
      return response;
    });
    button(root, '启用 P1–P4 分级').click();
    await vi.waitFor(() => expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true), {
      timeout: 1500,
    });
    const calls = server.calls.filter((call) => call.path.endsWith(':initializePriorities'));
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body?.['request_id']).toBe(calls[1]?.body?.['request_id']);
  });

  it('keeps a failed batch visible and preserves a continuation action', async () => {
    const server = new FakeServer();
    server.labels = [];
    server.initializeFails = true;
    const root = await open(server);
    button(root, '启用 P1–P4 分级').click();
    await vi.waitFor(() => expect(button(root, '继续设置').disabled).toBe(false), { timeout: 1500 });
    expect(root.querySelector('[role="status"].warn')?.textContent).toContain('UNAVAILABLE');
    server.initializeFails = false;
    button(root, '继续设置').click();
    await settle();
    expect(root.querySelector<HTMLElement>('.priority-setup')?.hidden).toBe(true);
  });
});
