import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { apiError, freezeClock, installFetch, json, renderApp, serve, PATHS } from '../test/harness';
import {
  GEMINI_ITEM,
  UNREACHABLE_ITEM,
  healthy,
  observedOnly,
  oneWarning,
  shell,
  todofyUnreachable,
  withCodex,
  withLinkOnly,
  type Scenario,
} from '../test/fixtures';
import { itemSummary, opsInbox } from '../test/ops-fixtures';

async function showHome(scenario: Scenario) {
  freezeClock();
  const calls = serve(scenario);
  renderApp();
  await screen.findByRole('region', { name: '需要你处理' });
  return calls;
}

const apps = () => screen.getByRole('region', { name: '应用' });

describe('首页', () => {
  it('shows every app, site and background service as a card opening its page, in registry order', async () => {
    await showHome(healthy());
    // 应用's grid rule (two to a row on a phone), without the descriptions.
    expect(within(apps()).getByRole('list', { name: '应用' })).toHaveClass('grid', 'grid-narrow');
    expect(apps().querySelector('.card-desc')).toBeNull();
    const links = within(apps())
      .getAllByRole('link')
      .filter((link) => link.getAttribute('href')?.startsWith('#/apps/'));
    // The design's cards in their order; an app added since (tools/new_app.py) joins its group.
    const design = [
      '#/apps/mail-hero',
      '#/apps/todofy',
      '#/apps/links',
      '#/apps/watch',
      '#/apps/fleet',
      '#/apps/mailsort',
      '#/apps/recall',
      '#/apps/newsletter-console',
      '#/apps/tasks',
      '#/apps/model-router',
      '#/apps/storage',
      '#/apps/website',
      '#/apps/notion-publish',
      '#/apps/newsletter',
      '#/apps/personal-mcp',
      '#/apps/codex-gateway',
    ];
    expect(
      links.map((link) => link.getAttribute('href')).filter((href) => href !== null && design.includes(href)),
    ).toEqual(design);
    // One status mark and one number each; never a made-up green for what Home does not read.
    expect(within(apps()).getByRole('link', { name: '邮件 › 收件：正常，今日收件 37，打开应用' })).toHaveTextContent(
      '邮件 › 收件 正常 · 今日收件 37',
    );
    expect(
      within(apps()).getByRole('link', { name: '邮件 › 摘要：正常，24 小时 41 封，打开应用' }),
    ).toBeInTheDocument();
    expect(within(apps()).getByRole('link', { name: '短链接：正常，响应 40 ms，打开应用' })).toBeInTheDocument();
    // Storage reports its own status through its Ops entrypoint.
    expect(within(apps()).getByRole('link', { name: '存储：正常，打开应用' })).toBeInTheDocument();
    expect(within(apps()).getByRole('link', { name: '网页监视：未知，打开应用' })).toBeInTheDocument();
    // Home itself is on 应用, not here; the whole list is one link away.
    expect(within(apps()).queryByText('个人控制台')).toBeNull();
    expect(within(apps()).getByRole('link', { name: '全部应用 →' })).toHaveAttribute('href', '#/apps');
    // Nothing on 首页 opens another site: the app's page does.
    expect(
      within(apps())
        .queryAllByRole('link')
        .filter((link) => link.getAttribute('target') === '_blank'),
    ).toEqual([]);
  });

  it("shows a background service's number like any app's", async () => {
    const scenario = healthy();
    scenario.home = {
      ...scenario.home,
      entries: [
        ...scenario.home.entries,
        {
          id: 'personal-mcp',
          level: 'ok',
          reason: null,
          checked_at: scenario.home.generated_at,
          consecutive_failures: 0,
          top_signals: [],
          metric: { kind: 'counter', name: 'active_subscriptions', value: 0 },
        },
      ],
    };
    await showHome(scenario);
    expect(within(apps()).getByRole('link', { name: '个人 MCP：正常，当前订阅 0，查看应用页' })).toHaveAttribute(
      'href',
      '#/apps/personal-mcp',
    );
  });

  it('says why first when an app is not ok', async () => {
    await showHome(oneWarning());
    expect(
      within(apps()).getByRole('link', { name: '邮件 › 摘要：需关注，模型预算超过 80%，打开应用' }),
    ).toBeInTheDocument();
  });

  it('opens the Codex service on its own page, which leads to the Model Router console', async () => {
    await showHome(withCodex());
    expect(within(apps()).getByRole('link', { name: /^Codex 推理：正常/ })).toHaveAttribute(
      'href',
      '#/apps/codex-gateway',
    );
  });

  it('shows a link-only entry by its host: no status, no fake green', async () => {
    await showHome(withLinkOnly());
    const link = within(apps()).getByRole('link', { name: 'Link Demo，link-demo.ziyixi.science，打开应用' });
    expect(link).toHaveTextContent('link-demo.ziyixi.science');
    expect(link.querySelector('.level')).toBeNull();
  });

  it('shows fresh Fleet and Newsletter monitoring without claiming provider success', async () => {
    const monitored = healthy();
    monitored.home = {
      ...monitored.home,
      entries: [
        ...monitored.home.entries.map((entry) =>
          entry.id === 'newsletter'
            ? {
                ...entry,
                level: 'ok' as const,
                checked_at: monitored.home.generated_at,
                metric: { kind: 'counter' as const, name: 'queued_count', value: 3 },
              }
            : entry,
        ),
        {
          id: 'fleet',
          level: 'ok',
          reason: null,
          checked_at: monitored.home.generated_at,
          consecutive_failures: 0,
          top_signals: [],
          metric: { kind: 'counter', name: 'heartbeat_age_seconds', value: 60 },
        },
      ],
    };
    await showHome(monitored);
    expect(within(apps()).getByRole('link', { name: '服务器：正常，距主机报告 1 分钟，打开应用' })).toBeInTheDocument();
    expect(within(apps()).getByRole('link', { name: 'Newsletter 引擎：正常，排队 3，查看应用页' })).toBeInTheDocument();
    expect(within(apps()).queryByText('邮件成功')).toBeNull();
  });

  it('shows one quiet line when everything is fine', async () => {
    await showHome(healthy());
    const strip = screen.getByRole('region', { name: /^全部正常 ?· 下次巡检 01:30$/ });
    expect(within(strip).queryByRole('list')).toBeNull();
  });

  it('never says 全部正常 over what the inbox has for the owner: it counts it and links to 事项', async () => {
    const incident = {
      name: 'opsIncidents/out_of_window',
      first_at: '2026-09-29T13:00:00.000Z',
      last_at: '2026-09-29T13:10:00.000Z',
      count: 1,
      item: 'opsItems/M-20',
    };
    await showHome({ ...healthy(), inbox: opsInbox({ incidents: [incident] }) });
    expect(screen.queryByText('全部正常')).toBeNull();
    const strip = screen.getByRole('region', { name: /^有 1 件需要你处理 ?· 下次巡检 01:30$/ });
    const link = within(strip).getByRole('link', { name: '有 1 件需要你处理' });
    expect(link).toHaveAttribute('href', '#/items');
    // An incident is critical; an item that needs the owner is as severe as it is.
    expect(link.querySelector('.level-danger')).not.toBeNull();
  });

  it('counts what needs the owner on 事项 too, as warning while none of it is critical', async () => {
    freezeClock();
    serve({ ...healthy(), inbox: opsInbox({ needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' })] }) });
    renderApp('#/items');
    const strip = await screen.findByRole('region', { name: /^有 2 件需要你处理 ?· 下次巡检 01:30$/ });
    expect(within(strip).getByRole('link', { name: '有 2 件需要你处理' }).querySelector('.level-warn')).not.toBeNull();
    expect(screen.queryByText('全部正常')).toBeNull();
  });

  it('counts what waits for the owner beside the reminders, so the strip never contradicts 需要你处理', async () => {
    await showHome({
      ...oneWarning(),
      inbox: opsInbox({
        needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' }), itemSummary({ name: 'opsItems/M-19' })],
      }),
    });
    const strip = await screen.findByRole('region', { name: '1 项需关注' });
    expect(await within(strip).findByRole('link', { name: '3 件需要你处理' })).toHaveAttribute('href', '#/items');
    expect(screen.getByRole('region', { name: '需要你处理' }).querySelectorAll('article')).toHaveLength(3);
  });

  it('counts no item whose condition recovered: 全部正常 stays, 事项 has no badge, and the cards stay below, quietly', async () => {
    await showHome({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [
          itemSummary({ name: 'opsItems/M-19', severity: 'critical', active: false }),
          itemSummary({ name: 'opsItems/M-20', severity: 'critical', active: false }),
        ],
      }),
    });
    expect(screen.getByRole('region', { name: /^全部正常 ?· 下次巡检 01:30$/ })).toBeInTheDocument();
    expect(screen.queryByText(/件需要你处理/)).toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: '视图' })).getByRole('link', { name: '事项' }),
    ).toBeInTheDocument();
    // Nothing to do, said without hiding the items still listed.
    const needs = screen.getByRole('region', { name: '需要你处理' });
    expect(needs).toHaveTextContent('没有需要你处理的事；条件已恢复的事项列在下面。');
    expect(within(within(needs).getByRole('region', { name: '条件已恢复' })).getAllByRole('article')).toHaveLength(2);
  });

  it('counts only the items whose condition is present, and is critical only for those', async () => {
    await showHome({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-19', severity: 'critical', active: false })],
      }),
    });
    const strip = screen.getByRole('region', { name: /^有 1 件需要你处理 ?· 下次巡检 01:30$/ });
    expect(within(strip).getByRole('link', { name: '有 1 件需要你处理' }).querySelector('.level-warn')).not.toBeNull();
    expect(
      within(screen.getByRole('navigation', { name: '视图' })).getByRole('link', { name: '事项，1 项需关注' }),
    ).toBeInTheDocument();
  });

  it('counts no security item whose condition recovered either: Home closes it by itself, so it waits quietly below', async () => {
    await showHome({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [
          itemSummary({ name: 'opsItems/M-19', severity: 'critical', security: true, active: false }),
          itemSummary({ name: 'opsItems/M-20', active: false }),
        ],
      }),
    });
    expect(screen.getByRole('region', { name: /^全部正常 ?· 下次巡检 01:30$/ })).toBeInTheDocument();
    const needs = screen.getByRole('region', { name: '需要你处理' });
    expect(needs).toHaveTextContent('没有需要你处理的事；条件已恢复的事项列在下面。');
    const recovered = within(needs).getByRole('region', { name: '条件已恢复' });
    expect(
      within(recovered)
        .getAllByRole('article')
        .map((card) => card.getAttribute('aria-labelledby')),
    ).toEqual(['card-M-19', 'card-M-20']);
  });

  it('counts a recovered item while Home has no policy it can use, as nothing closes it then', async () => {
    await showHome({
      ...healthy(),
      inbox: opsInbox({
        policy: 'missing',
        needs_owner: [itemSummary({ name: 'opsItems/M-19', severity: 'critical', security: true, active: false })],
      }),
    });
    const strip = screen.getByRole('region', { name: /^有 1 件需要你处理 ?· 下次巡检 01:30$/ });
    expect(
      within(strip).getByRole('link', { name: '有 1 件需要你处理' }).querySelector('.level-danger'),
    ).not.toBeNull();
    const needs = screen.getByRole('region', { name: '需要你处理' });
    expect(within(needs).queryByRole('region', { name: '条件已恢复' })).toBeNull();
  });

  // The Worker lists the live items first: what it left out recovered too once its list holds a recovered item.
  const cut: [string, ReturnType<typeof itemSummary>[], number, string][] = [
    [
      'ends with recovered items, so the ones left out recovered too',
      [
        ...Array.from({ length: 18 }, (_, n) => itemSummary({ name: `opsItems/M-${String(n + 1)}` })),
        itemSummary({ name: 'opsItems/M-31', active: false }),
        itemSummary({ name: 'opsItems/M-32', active: false }),
      ],
      18,
      '还有 3 项条件已恢复的，在事项页查看。',
    ],
    [
      'holds live items only, so the ones left out count as live',
      Array.from({ length: 20 }, (_, n) => itemSummary({ name: `opsItems/M-${String(n + 1)}` })),
      23,
      '还有 3 项，在事项页查看。',
    ],
  ];
  it.each(cut)('reads a cut list that %s', async (_name, items, count, more) => {
    await showHome({ ...healthy(), inbox: opsInbox({ needs_owner: items, needs_owner_omitted: 3 }) });
    expect(
      screen.getByRole('region', { name: new RegExp(`^有 ${String(count)} 件需要你处理 ?· 下次巡检 01:30$`) }),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '需要你处理' })).toHaveTextContent(more);
  });

  it('shows one warning on its card and the strip, without a sentence that fits every code', async () => {
    await showHome(oneWarning());
    const strip = screen.getByRole('region', { name: '1 项需关注' });
    const item = within(strip).getByRole('listitem');
    expect(item).toHaveTextContent('邮件 → 任务 › Todofy 摘要：模型预算超过 80%（82%） · 开始于 昨天 11:20');
    expect(within(item).getAllByRole('link')[0]).toHaveAttribute('href', '#/flows/mail-to-task/consume');
    // A code without guidance of its own gets none (no generic two sentences on every tab).
    expect(within(item).queryByText(/下一步/)).toBeNull();
    expect(within(apps()).getByRole('link', { name: /^邮件 › 摘要：需关注/ })).toBeInTheDocument();
    expect(within(apps()).getByRole('link', { name: /^邮件 › 收件：正常/ })).toBeInTheDocument();
  });

  it('shows a stale links backup on its card and links the strip to its page', async () => {
    const base = healthy();
    const since = '2026-09-26T05:30:00Z';
    const links = {
      level: 'critical' as const,
      reason: 'backup_stale',
      consecutive_failures: 0,
      metric: null,
      top_signals: [{ code: 'backup_stale', severity: 'critical' as const, since }],
    };
    const item = {
      source: 'links',
      code: 'backup_stale',
      severity: 'critical' as const,
      since,
      metrics: { age_seconds: 345_600, has_backup: 1 },
      target: { view: 'ops' as const, entry: 'links' },
    };
    const home = {
      ...base.home,
      entries: base.home.entries.map((e) => (e.id === 'links' ? { ...e, ...links } : e)),
      attention: { level: 'critical' as const, items: [item], info: [], held: [] },
      badges: { ...base.home.badges, ops: 1 },
    };
    await showHome({ ...base, home });
    const strip = screen.getByRole('region', { name: '1 项故障' });
    expect(within(strip).getByRole('listitem')).toHaveTextContent('短链接：备份过旧');
    expect(within(strip).getByRole('link', { name: /^查看：短链接/ })).toHaveAttribute('href', '#/apps/links');
    expect(within(apps()).getByRole('link', { name: '短链接：故障，备份过旧，打开应用' })).toHaveAttribute(
      'href',
      'https://s.ziyixi.science/_/',
    );
    // The tab of the apps' pages carries its badge.
    expect(screen.getByRole('link', { name: '应用，1 项需关注' })).toBeInTheDocument();
    // 首页 spells out the explanation; another tab folds it under 说明.
    expect(
      within(strip)
        .getByText(/没有新的完整成功备份记录/)
        .closest('details'),
    ).toBeNull();
    renderApp('#/items');
    await waitFor(() => expect(document.querySelector('details.attention-more')).not.toBeNull());
    const folded = document.querySelector('details.attention-more') as HTMLElement;
    expect(folded.querySelector('summary')).toHaveTextContent('说明');
    expect(folded).toHaveTextContent('没有新的完整成功备份记录');
  });

  it('greys only the unreachable app and says why', async () => {
    await showHome(todofyUnreachable());
    expect(
      within(apps()).getByRole('link', { name: '邮件 › 摘要：无法连接，连续 2 次，打开应用' }),
    ).toBeInTheDocument();
    expect(within(apps()).getByRole('link', { name: /^邮件 › 收件：正常/ })).toBeInTheDocument();
    const strip = screen.getByRole('region', { name: '1 项故障' });
    expect(within(strip).getByRole('listitem')).toHaveTextContent('邮件 › 摘要：应用无法连接');
    expect(within(strip).getByRole('link', { name: /^查看/ })).toHaveAttribute('href', '#/apps/todofy');
  });

  it('never says 全部正常 while a tile is 未知 or 需关注: observed items lead, unknown first, with badges', async () => {
    await showHome(observedOnly());
    expect(screen.queryByText('全部正常')).toBeNull();
    const strip = screen.getByRole('region', { name: '1 项未知 · 1 项需关注' });
    const items = within(strip).getAllByRole('listitem');
    expect(items.map((item) => item.querySelector('.strip-text')?.textContent)).toEqual([
      '邮件 › 摘要：无法连接',
      '个人网站：HTTP 状态异常',
    ]);
    // An observed item of an entry opens the entry's page.
    expect(within(items[0]!).getByRole('link')).toHaveAttribute('href', '#/apps/todofy');
    expect(screen.getByRole('link', { name: '首页，2 项需关注' })).toBeInTheDocument();
  });

  it('says so when the scheduled checks stopped (C3)', async () => {
    const base = healthy();
    const lastTick = '2026-09-29T14:00:00.000Z';
    const item = {
      source: 'dashboard',
      code: 'tick_stale',
      severity: 'warning' as const,
      since: lastTick,
      metrics: { minutes_since: 180 },
      target: { view: 'ops' as const },
    };
    const home = {
      ...base.home,
      attention: { level: 'warning' as const, items: [item], info: [], held: [] },
      badges: { ...base.home.badges, ops: 1 },
      refresh: { ...base.home.refresh, last_tick_at: lastTick },
    };
    await showHome({ ...base, home });
    const strip = screen.getByRole('region', { name: '1 项需关注' });
    expect(within(strip).getByText(/定时检查已/, { selector: '.strip-note' })).toHaveTextContent(
      '定时检查已 3 小时 未运行：自动降载和金丝雀都已停止，页面数据可能过时。',
    );
    expect(within(strip).getByRole('listitem')).toHaveTextContent('个人控制台：定时检查已停止');
  });

  it('shows the first-tick state before any data exists, never 全部正常 (C3)', async () => {
    const base = healthy();
    const fresh = shell({
      attention: { level: 'unknown', items: [], info: [], held: [] },
      refresh: { ...base.home.refresh, last_tick_at: null },
    });
    await showHome({ ...base, home: { ...base.home, ...fresh } });
    expect(screen.getByRole('region', { name: /^尚未完成巡检 ?· 下次巡检 01:30$/ })).toBeInTheDocument();
    expect(screen.queryByText('全部正常')).toBeNull();
  });

  it('keeps the cards as links while loading, with skeleton status lines', async () => {
    freezeClock();
    const scenario = healthy();
    installFetch((call) =>
      call.path === PATHS.registry ? json(scenario.registry) : new Promise<Response>(() => undefined),
    );
    renderApp();
    const mail = await screen.findByRole('link', { name: '邮件 › 收件，打开应用' });
    expect(mail).toHaveAttribute('href', 'https://mail-hero.ziyixi.science/');
    expect(mail.querySelector('.skeleton-line')).not.toBeNull();
  });

  it('marks every status unknown when the view fails, keeping the links', async () => {
    freezeClock();
    const scenario = healthy();
    installFetch((call) =>
      call.path === PATHS.registry ? json(scenario.registry) : apiError(503, 'unavailable', '服务暂时不可用'),
    );
    renderApp();
    // The home view's failure and the inbox's are each said once.
    await waitFor(() =>
      expect(screen.getAllByRole('alert').map((alert) => alert.textContent)).toEqual([
        expect.stringContaining('无法加载首页数据：服务暂时不可用'),
        expect.stringContaining('无法读取事项：服务暂时不可用'),
      ]),
    );
    expect(await within(apps()).findByRole('link', { name: '邮件 › 收件：未知，打开应用' })).toHaveAttribute(
      'href',
      'https://mail-hero.ziyixi.science/',
    );
    expect(within(apps()).getByRole('link', { name: '详情：邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
  });

  it('renders control_unavailable_count notice, held badges, and expand/collapse toggle on the attention strip', async () => {
    const base = healthy();
    const items = [
      UNREACHABLE_ITEM,
      GEMINI_ITEM,
      {
        ...GEMINI_ITEM,
        source: 'mail-hero',
        code: 'delivery_failed',
        target: { view: 'ops' as const, entry: 'mail-hero' },
      },
      { ...GEMINI_ITEM, source: 'links', code: 'backup_stale', target: { view: 'ops' as const, entry: 'links' } },
    ];
    const home = {
      ...base.home,
      attention: {
        level: 'critical' as const,
        items,
        info: [],
        held: [
          {
            entry: 'todofy',
            code: 'gemini_budget_80',
            target: { view: 'flows' as const, flow: 'mail-to-task', stage: 'consume', entry: 'todofy' },
          },
        ],
        control_unavailable_count: 2,
      },
    };
    await showHome({ ...base, home });
    const user = userEvent.setup();
    const strip = screen.getByRole('region', { name: /1 项故障 · 3 项需关注/ });

    expect(within(strip).getByText(/2 项提醒暂不能关闭：提醒控制存储已满/)).toBeInTheDocument();

    const list = within(strip).getByRole('list', { name: '需关注的项目' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);

    const toggle = within(strip).getByRole('button', { name: '还有 1 项' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(within(list).getAllByRole('listitem')).toHaveLength(4);
    expect(toggle).toHaveTextContent('收起');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    await user.click(toggle);
    expect(within(list).getAllByRole('listitem')).toHaveLength(3);

    const tags = within(strip).getByRole('list', { name: '已暂停与提示' });
    expect(within(tags).getByText(/已暂停：邮件 › 摘要 Todofy 摘要（模型预算超过 80%）/)).toBeInTheDocument();
  });
});
