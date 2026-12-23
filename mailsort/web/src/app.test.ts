/** The shell, read-only model history, mode settings and range undo, through the shared API. */
import { chooseDay, chooseOption, kitTrigger, openOptions, shownValue } from '@ziyixi/ui-dom/testing';
import { mountApp, type Host } from './app.ts';
import { relative } from './format.ts';
import { FakeServer, label, ledgerEntry, NOW, reviewItem, settle } from './test/fakeServer.ts';
import { ReplayEvaluation_State, ReplayEvaluationSchema } from '@ziyixi/proto/mailsort/ui/v2/replay_pb';
import { Mode, ServiceStatus_AuthState } from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';

const host: Host = { now: () => NOW, confirm: () => Promise.resolve(true) };

async function open(server: FakeServer, path: string, with_: Host = host): Promise<HTMLElement> {
  server.install();
  window.history.replaceState(null, '', path);
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root, with_);
  await settle();
  return root;
}

const toastText = (root: HTMLElement) => root.querySelector('#toast')?.textContent ?? '';

function buttonNamed(root: ParentNode, text: string, index = 0): HTMLButtonElement {
  const found = [...root.querySelectorAll('button')].filter((node) => node.textContent === text);
  const button = found[index];
  if (button === undefined) throw new Error(`no button ${text}`);
  return button;
}

describe('the shell', () => {
  it('uses P1-P4 names in review, charts, undo options and replay results', async () => {
    const server = new FakeServer();
    server.labels = [label('p1', 'P1'), label('p2', 'P2'), label('p3', 'P3'), label('p4', 'P4')];
    server.reviewItems = [reviewItem('a')];
    server.replay = create(ReplayEvaluationSchema, {
      name: 'replayEvaluation',
      state: ReplayEvaluation_State.SUCCEEDED,
      totalCount: 1,
      evaluatedCount: 1,
      autoCount: 1,
      mismatches: [{ decidedLabel: 'labels/p2', ownerLabel: 'labels/p3', mailCount: 1 }],
    });
    const root = await open(server, '/review');
    expect(root.querySelector('.rows')?.textContent).toContain('P2');
    const navigate = async (path: string) => {
      root.querySelector<HTMLAnchorElement>(`nav a[href="${path}"]`)?.click();
      await settle();
      expect(root.textContent).not.toContain('旧主题');
    };
    await navigate('/overview');
    expect(root.querySelector('.pc-legend')?.textContent).toContain('P2');
    await navigate('/labels');
    await navigate('/settings');
    kitTrigger(root, '分级').click();
    expect(openOptions()).toEqual(['全部分级', 'P1', 'P2', 'P3', 'P4']);
    kitTrigger(root, '分级').click();
    expect(root.querySelector('.replay-mismatches')?.textContent).toContain('P2 → 你的回答：P3');
    await navigate('/labels');
    expect([...root.querySelectorAll('.leaf-name')].map((node) => node.textContent)).toEqual(['P1', 'P2', 'P3', 'P4']);
  });

  it('puts the app switcher in place of the name and names the browser tab after the page', async () => {
    const server = new FakeServer();
    const root = await open(server, '/labels');
    const switcher = root.querySelector('.pc-appbar .pc-switcher-button');
    expect(switcher?.getAttribute('aria-label')).toBe('邮件，切换应用');
    expect(switcher?.getAttribute('aria-expanded')).toBe('false');
    expect(root.querySelector('.pc-appbar-end .status-line')).not.toBeNull();
    expect(document.title).toBe('设置 · 邮件');
  });

  it('opens overview by default without reading a review queue', async () => {
    const server = new FakeServer();
    const root = await open(server, '/');
    expect(root.querySelector('h1')?.textContent).toBe('总览');
    expect(root.querySelector('.pc-tabs a[aria-current="page"]')?.textContent).toBe('总览');
    expect(root.querySelector<HTMLElement>('.pc-subtabs')?.hidden).toBe(true);
    expect(server.calls.some((call) => call.path.includes('reviewItems'))).toBe(false);
  });

  it("has the 邮件 suite's tabs, the quiet status line, and answers an unknown path", async () => {
    const server = new FakeServer();
    server.reviewItems = [reviewItem('a'), reviewItem('b'), reviewItem('c')];
    const root = await open(server, '/nowhere');
    const tabs = [...root.querySelectorAll<HTMLAnchorElement>('.pc-tabs a')];
    expect(tabs.map((a) => a.textContent)).toEqual(['总览', '来信', '日报', '投递', '设置']);
    // This app's page is a path; the suite's other apps open at their own address in this page's zone.
    expect(tabs.map((a) => a.getAttribute('href'))).toEqual([
      '/overview',
      'https://mail-hero.localhost/inbox',
      'https://todofy.localhost/digest',
      'https://mail-hero.localhost/dashboard',
      '/labels',
    ]);
    expect(root.querySelectorAll('.pc-tabs a[aria-current]').length).toBe(0);
    expect(root.querySelector<HTMLElement>('.pc-subtabs')?.hidden).toBe(true);
    const line = root.querySelector('.status-line');
    expect([...(line?.children ?? [])].map((part) => part.textContent)).toEqual([
      '影子',
      'Gmail ✓ 只读',
      '下次 Gmail 维护 5 分钟后',
    ]);
    expect(root.textContent).toContain('找不到这个页面');
  });

  it('says what is wrong with Gmail instead of the check mark, and badges the live mode', async () => {
    const server = new FakeServer();
    server.status = { authState: ServiceStatus_AuthState.FAILED, effectiveMode: Mode.LIVE };
    const root = await open(server, '/settings');
    expect(root.querySelector('.status-line .chip.accent')?.textContent).toBe('正式');
    expect(root.querySelector('.status-line .problem')?.textContent).toBe('Gmail 授权失效');
    // Its settings sit under 设置, beside the other mail apps'.
    expect(root.querySelector('.pc-tabs a[aria-current="page"]')?.textContent).toBe('设置');
    expect(root.querySelector('.pc-subtabs a[aria-current="page"]')?.textContent).toBe('分拣设置');
  });

  it('keeps the focus on a tab chosen by keyboard: the tabs are only marked, never drawn again', async () => {
    const server = new FakeServer();
    server.reviewItems = [reviewItem('a')];
    const root = await open(server, '/labels');
    const overview = root.querySelector<HTMLAnchorElement>('.pc-tabs a[href="/overview"]');
    if (overview === null) throw new Error('no tab');
    overview.focus();
    overview.click();
    await settle();
    expect(overview.isConnected).toBe(true);
    expect(document.activeElement).toBe(overview);
    expect(overview.getAttribute('aria-current')).toBe('page');
    expect(root.querySelectorAll('.pc-tabs a[aria-current]').length).toBe(1);
  });

  it('says 马上 for a time less than a minute ahead, 刚刚 for one just past', () => {
    expect(relative(timestampFromMs(NOW + 20_000), NOW)).toBe('马上');
    expect(relative(timestampFromMs(NOW - 20_000), NOW)).toBe('刚刚');
    expect(relative(timestampFromMs(NOW + 300_000), NOW)).toBe('5 分钟后');
    expect(relative(timestampFromMs(NOW - 3 * 3_600_000), NOW)).toBe('3 小时前');
  });

  it('moves between tabs without reloading; 规则 has no page of its own any more', async () => {
    const server = new FakeServer();
    const root = await open(server, '/rules');
    expect(root.textContent).toContain('找不到这个页面');
    root.querySelector<HTMLAnchorElement>('.pc-tabs a[href="/labels"]')?.click();
    await settle();
    expect(window.location.pathname).toBe('/labels');
    expect(root.querySelector('.pc-subtabs a[aria-current="page"]')?.textContent).toBe('分级');
    root.querySelector<HTMLAnchorElement>('.pc-tabs a[href="/overview"]')?.click();
    await settle();
    expect(window.location.pathname).toBe('/overview');
    expect(root.querySelector('h1')?.textContent).toBe('总览');
  });
});

describe('leaving with unsaved text', () => {
  /** Whether the browser would ask before the page goes. */
  const asks = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));

  it('asks before the page goes only while the prompt has unsaved text', async () => {
    const root = await open(new FakeServer(), '/settings');
    expect(asks()).toBe(false);
    const rules = root.querySelector<HTMLTextAreaElement>('#classification-personal-rules');
    if (rules === null) throw new Error('no personal rules');
    const saved = rules.value;
    rules.value = '没保存的合成规则';
    rules.dispatchEvent(new Event('input', { bubbles: true }));
    expect(asks()).toBe(true);
    rules.value = saved;
    rules.dispatchEvent(new Event('input', { bubbles: true }));
    expect(asks()).toBe(false);
  });
});

describe('historical review', () => {
  it('shows legacy records and candidates without learning or mutation controls', async () => {
    const server = new FakeServer();
    server.reviewItems = [reviewItem('a'), reviewItem('b', { reason: 'model_unavailable', candidates: [] })];
    const root = await open(server, '/review');
    expect(root.querySelector('h1')?.textContent).toBe('历史待审记录');
    expect(root.querySelectorAll('ul.rows > li')).toHaveLength(2);
    expect(root.querySelector('.rows')?.textContent).toContain('主题 a');
    expect(root.querySelector('.rows')?.textContent).toContain('旧模型候选：P2 60%');
    expect(root.querySelector('.rows')?.textContent).toContain('模型暂不可用');
    expect(root.querySelector('#view')?.textContent).toContain('不再从确认或纠正中学习');
    expect(root.querySelectorAll('#view button, #view input, #view select')).toHaveLength(0);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    await settle();
    expect(server.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('reports empty historical records without promising an uncertainty fallback', async () => {
    const root = await open(new FakeServer(), '/review');
    expect(root.querySelector('.pc-empty-title')?.textContent).toBe('没有历史待审记录');
    expect(root.textContent).not.toContain('拿不准的邮件已归 P1');
    expect(root.querySelector('.pc-tabs a .chip')).toBeNull();
  });
});

describe('设置', () => {
  it('has mode, undo and read-only model history', async () => {
    const root = await open(new FakeServer(), '/settings');
    expect([...root.querySelectorAll('#view h2')].map((node) => node.textContent)).toEqual([
      '模式',
      '分类引擎',
      '自动分类间隔',
      'Claude 模型与用量',
      '分类提示词',
      '撤销',
      '历史效果检查',
    ]);
    expect(root.querySelectorAll('input[type="number"]').length).toBe(0);
    expect(root.querySelector('[aria-label="模式"] [aria-pressed="true"]')?.textContent).toBe('影子');
    expect(root.textContent).toContain('只判断和记录，不改 Gmail');
    expect(root.textContent).not.toContain('导出过滤器');
  });

  it('changes the mode with only mode and the etag in the mask, after asking for 正式', async () => {
    const server = new FakeServer();
    const asked: string[] = [];
    const root = await open(server, '/settings', {
      now: () => NOW,
      confirm: (message) => (asked.push(message), Promise.resolve(true)),
    });
    buttonNamed(root, '正式').click();
    await settle();
    expect(asked).toEqual([
      '切到正式？新邮件会打上 P1、P2、P3、P4 标签。P1 留在收件箱，P2、P3、P4 自动归档，未读状态保持不变。',
    ]);
    const patch = server.calls.find((call) => call.method === 'PATCH');
    expect(decodeURIComponent(patch?.path ?? '')).toContain('update_mask=mode,etag');
    expect(patch?.body).toMatchObject({ mode: 'live', etag: 's1' });
    expect(toastText(root)).toBe('已切到正式');
    expect(root.querySelector('[aria-label="模式"] [aria-pressed="true"]')?.textContent).toBe('正式');
    expect(root.querySelector('.status-line .chip')?.textContent).toBe('正式');
    // Choosing the mode in force sends nothing.
    buttonNamed(root, '正式').click();
    await settle();
    expect(server.calls.filter((call) => call.method === 'PATCH').length).toBe(1);
  });

  it('says when 正式 cannot write yet: the grant is read-only', async () => {
    const server = new FakeServer();
    Object.assign(server.settings, { mode: Mode.LIVE, effectiveMode: Mode.LIVE });
    const root = await open(server, '/settings');
    const line = root.querySelector('.pc-card p.hint');
    expect(line?.textContent).toBe('Gmail 只读授权，还不会写入：在本机运行 mint-token.mjs --scope modify');
    expect(line?.classList.contains('warn')).toBe(true);
    // With the write grant, what live does.
    server.status = { writeScope: true };
    const again = await open(server, '/settings');
    expect(again.querySelector('.pc-card p.hint')?.textContent).toBe(
      '按 P1、P2、P3、P4 分级；P1 留在收件箱，P2、P3、P4 归档，未读状态不变',
    );
  });

  it('says in the mode card that the Gmail login is lost and how to get it back', async () => {
    const server = new FakeServer();
    Object.assign(server.settings, { mode: Mode.LIVE, effectiveMode: Mode.LIVE });
    server.status = { authState: ServiceStatus_AuthState.FAILED, writeScope: true };
    const root = await open(server, '/settings');
    const line = root.querySelector('.pc-card p.hint');
    expect(line?.textContent).toBe('Gmail 授权失效，新邮件不会分拣：在本机运行 mint-token.mjs --scope modify');
    expect(line?.classList.contains('warn')).toBe(true);
    expect(root.textContent).not.toContain('下批判断');
  });

  it('explains the deployment’s ceiling in one line', async () => {
    const server = new FakeServer();
    Object.assign(server.settings, { mode: Mode.LIVE, effectiveMode: Mode.SHADOW });
    const root = await open(server, '/settings');
    expect(root.textContent).toContain('受部署上限限制，按影子运行');
  });

  it('previews a range undo, then undoes it in rounds of 20 until none is left', async () => {
    const server = new FakeServer();
    const old = timestampFromMs(NOW - 3 * 86_400_000);
    server.ledgerEntries = [
      ...Array.from({ length: 45 }, (_, i) => ledgerEntry(`e${String(i).padStart(2, '0')}`)),
      ledgerEntry('gone', { undoable: false }),
      ...Array.from({ length: 10 }, (_, i) => ledgerEntry(`old${String(i)}`, { createTime: old })),
    ];
    const root = await open(server, '/settings');
    // 24 小时 is the default range.
    expect(root.querySelector('[aria-label="时间"] [aria-pressed="true"]')?.textContent).toBe('24 小时');
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('将撤销 45 条');
    expect(server.calls.some((call) => call.path === '/api/v2/ledgerEntries:undo')).toBe(false);
    buttonNamed(root, '确认撤销').click();
    await settle(20);
    const undos = server.calls.filter((call) => call.path === '/api/v2/ledgerEntries:undo');
    expect(undos.length).toBe(3);
    expect(new Set(undos.map((call) => String(call.body?.['request_id']))).size).toBe(3);
    expect(server.ledgerEntries.filter((item) => item.undoable).map((item) => item.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `ledgerEntries/old${String(i)}`),
    );
    expect(toastText(root)).toBe('已撤销 45 条');
    expect(root.textContent).not.toContain('确认撤销');
  });

  it('tries each entry of a range once: mail gone from Gmail counts once and does not hold up the rest', async () => {
    const server = new FakeServer();
    server.ledgerEntries = Array.from({ length: 50 }, (_, i) => ledgerEntry(`e${String(i).padStart(2, '0')}`));
    for (const { name } of server.ledgerEntries.slice(0, 22)) server.refused.add(name);
    const root = await open(server, '/settings');
    buttonNamed(root, '预览').click();
    await settle(10);
    buttonNamed(root, '确认撤销').click();
    await settle(20);
    expect(toastText(root)).toBe('已撤销 28 条，22 条失败');
    expect(server.calls.filter((call) => call.path === '/api/v2/ledgerEntries:undo')).toHaveLength(3);
  });

  it('undoes one label’s entries only when a label is chosen, and says so in the preview', async () => {
    const server = new FakeServer();
    server.labels = [label('p4', 'P4'), label('p2', 'P2')];
    server.ledgerEntries = [
      ledgerEntry('t1', { label: 'labels/p4' }),
      ledgerEntry('n1'),
      ledgerEntry('t2', { label: 'labels/p4' }),
    ];
    const root = await open(server, '/settings');
    expect(shownValue(kitTrigger(root, '分级'))).toBe('全部分级');
    chooseOption(root, '分级', 'P4');
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('将撤销“P4”的 2 条');
    buttonNamed(root, '确认撤销').click();
    await settle(10);
    expect(server.calls.find((call) => call.path === '/api/v2/ledgerEntries:undo')?.body?.['label']).toBe('labels/p4');
    expect(server.ledgerEntries.map((item) => [item.name, item.undoable])).toEqual([
      ['ledgerEntries/t1', false],
      ['ledgerEntries/n1', true],
      ['ledgerEntries/t2', false],
    ]);
    expect(toastText(root)).toBe('已撤销 2 条');
  });

  it('says when there is nothing to undo, and checks a range of one’s own', async () => {
    const server = new FakeServer();
    server.ledgerEntries = [ledgerEntry('old', { createTime: timestampFromMs(NOW - 2 * 86_400_000) })];
    const root = await open(server, '/settings');
    buttonNamed(root, '1 小时').click();
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('这段时间没有可撤销的写入');
    expect([...root.querySelectorAll('button')].some((node) => node.textContent === '确认撤销')).toBe(false);

    buttonNamed(root, '自定义').click();
    expect(kitTrigger(root, '开始日期').closest('[hidden]')).toBeNull();
    buttonNamed(root, '预览').click();
    expect(toastText(root)).toBe('请选择开始和结束时间');
    chooseDay(root, '开始日期', '2026-08-01');
    chooseDay(root, '结束日期', '2026-09-15');
    buttonNamed(root, '预览').click();
    expect(toastText(root)).toBe('最多 31 天');
    chooseDay(root, '开始日期', '2026-09-29');
    chooseDay(root, '结束日期', '2026-09-30');
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('将撤销 1 条');
  });

  it('takes a day without a time as the whole day, the last one too', async () => {
    const server = new FakeServer();
    // 10:00 of two days in the browser's zone.
    const at = (day: string) => timestampFromMs(Date.parse(`${day}T10:00`));
    server.ledgerEntries = [
      ledgerEntry('second', { createTime: at('2026-09-30') }),
      ledgerEntry('first', { createTime: at('2026-09-29') }),
    ];
    const root = await open(server, '/settings');
    buttonNamed(root, '自定义').click();
    chooseDay(root, '开始日期', '2026-09-29');
    chooseDay(root, '结束日期', '2026-09-29');
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('将撤销 1 条');
    chooseDay(root, '结束日期', '2026-09-30');
    buttonNamed(root, '预览').click();
    await settle(10);
    expect(root.textContent).toContain('将撤销 2 条');
    chooseDay(root, '开始日期', '2026-10-01');
    buttonNamed(root, '预览').click();
    expect(toastText(root)).toBe('结束时间要晚于开始时间');
  });

  it('keeps old label consolidation and Gmail import out of settings and out of API reads', async () => {
    const server = new FakeServer();
    const root = await open(server, '/settings');
    expect(root.textContent).not.toMatch(/整理标签|从 Gmail 同步|可信域名/);
    expect(server.calls.some((call) => /labelConsolidation|:sync/.test(call.path))).toBe(false);
  });
});
