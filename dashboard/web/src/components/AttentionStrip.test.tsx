import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { freezeClock, renderApp, serve } from '../test/harness';
import {
  GEMINI_ITEM,
  UNREACHABLE_ITEM,
  healthy,
  observedOnly,
  oneWarning,
  shell,
  todofyUnreachable,
  type Scenario,
} from '../test/fixtures';
import { itemSummary, opsInbox } from '../test/ops-fixtures';

async function showItems(scenario: Scenario) {
  freezeClock();
  serve(scenario);
  renderApp('#/items');
  await screen.findByRole('group', { name: 'Agent 模式' });
}

/** The strip over 事项 and the lists under it (components/AttentionStrip.tsx), and what it folds on the other tabs. */
describe('the attention strip', () => {
  it('shows one quiet line when everything is fine', async () => {
    await showItems(healthy());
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
    await showItems({ ...healthy(), inbox: opsInbox({ incidents: [incident] }) });
    expect(screen.queryByText('全部正常')).toBeNull();
    const strip = screen.getByRole('region', { name: /^有 1 件需要你处理 ?· 下次巡检 01:30$/ });
    const link = within(strip).getByRole('link', { name: '有 1 件需要你处理' });
    expect(link).toHaveAttribute('href', '#/items');
    // An incident is critical; an item that needs the owner is as severe as it is.
    expect(link.querySelector('.level-danger')).not.toBeNull();
  });

  it('counts what needs the owner as warning while none of it is critical', async () => {
    await showItems({
      ...healthy(),
      inbox: opsInbox({ needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' })] }),
    });
    const strip = await screen.findByRole('region', { name: /^有 2 件需要你处理 ?· 下次巡检 01:30$/ });
    expect(within(strip).getByRole('link', { name: '有 2 件需要你处理' }).querySelector('.level-warn')).not.toBeNull();
    expect(screen.queryByText('全部正常')).toBeNull();
  });

  it('counts what waits for the owner beside the reminders, so the strip never contradicts 需要你处理', async () => {
    await showItems({
      ...oneWarning(),
      inbox: opsInbox({
        needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' }), itemSummary({ name: 'opsItems/M-19' })],
      }),
    });
    const strip = await screen.findByRole('region', { name: '1 项需关注' });
    expect(await within(strip).findByRole('link', { name: '3 件需要你处理' })).toHaveAttribute('href', '#/items');
    expect(screen.getByRole('region', { name: '需要你处理' }).querySelectorAll('article')).toHaveLength(3);
  });

  it('counts no item whose condition recovered: 全部正常 stays, and the cards stay below, quietly', async () => {
    await showItems({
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
    // Nothing to do, said without hiding the items still listed.
    const needs = screen.getByRole('region', { name: '需要你处理' });
    expect(needs).toHaveTextContent('没有需要你处理的事；条件已恢复的事项列在下面。');
    expect(within(within(needs).getByRole('region', { name: '条件已恢复' })).getAllByRole('article')).toHaveLength(2);
  });

  it('counts only the items whose condition is present, and is critical only for those', async () => {
    await showItems({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-19', severity: 'critical', active: false })],
      }),
    });
    const strip = screen.getByRole('region', { name: /^有 1 件需要你处理 ?· 下次巡检 01:30$/ });
    expect(within(strip).getByRole('link', { name: '有 1 件需要你处理' }).querySelector('.level-warn')).not.toBeNull();
  });

  it('counts no security item whose condition recovered either: Home closes it by itself, so it waits quietly below', async () => {
    await showItems({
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
    await showItems({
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
      '还有 3 项条件已恢复的，看全部。',
    ],
    [
      'holds live items only, so the ones left out count as live',
      Array.from({ length: 20 }, (_, n) => itemSummary({ name: `opsItems/M-${String(n + 1)}` })),
      23,
      '还有 3 项，看全部。',
    ],
  ];
  it.each(cut)('reads a cut list that %s', async (_name, items, count, more) => {
    await showItems({ ...healthy(), inbox: opsInbox({ needs_owner: items, needs_owner_omitted: 3 }) });
    expect(
      screen.getByRole('region', { name: new RegExp(`^有 ${String(count)} 件需要你处理 ?· 下次巡检 01:30$`) }),
    ).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '需要你处理' })).toHaveTextContent(more);
  });

  it('shows one warning, without a sentence that fits every code', async () => {
    await showItems(oneWarning());
    const strip = screen.getByRole('region', { name: '1 项需关注' });
    const item = within(strip).getByRole('listitem');
    expect(item).toHaveTextContent('邮件 → 任务 › Todofy 摘要：模型预算超过 80%（82%） · 开始于 昨天 11:20');
    expect(within(item).getAllByRole('link')[0]).toHaveAttribute('href', '#/flows/mail-to-task/consume');
    // A code without guidance of its own gets none (no generic two sentences on every tab).
    expect(within(item).queryByText(/下一步/)).toBeNull();
  });

  it('links a stale backup to the page of its app, and spells the reason out on 事项 only', async () => {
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
    await showItems({ ...base, home });
    const strip = screen.getByRole('region', { name: '1 项故障' });
    expect(within(strip).getByRole('listitem')).toHaveTextContent('短链接：备份过旧');
    expect(within(strip).getByRole('link', { name: /^查看：短链接/ })).toHaveAttribute('href', '#/apps/links');
    // 事项 spells out the explanation; another tab folds it under 说明.
    expect(
      within(strip)
        .getByText(/没有新的完整成功备份记录/)
        .closest('details'),
    ).toBeNull();
    renderApp('#/apps');
    await waitFor(() => expect(document.querySelector('details.attention-more')).not.toBeNull());
    const folded = document.querySelector('details.attention-more') as HTMLElement;
    expect(folded.querySelector('summary')).toHaveTextContent('说明');
    expect(folded).toHaveTextContent('没有新的完整成功备份记录');
  });

  it('names the app that cannot be reached and opens its page', async () => {
    await showItems(todofyUnreachable());
    const strip = screen.getByRole('region', { name: '1 项故障' });
    expect(within(strip).getByRole('listitem')).toHaveTextContent('邮件 › 摘要：应用无法连接');
    expect(within(strip).getByRole('link', { name: /^查看/ })).toHaveAttribute('href', '#/apps/todofy');
  });

  it('never says 全部正常 while a tile is 未知 or 需关注: observed items lead, unknown first', async () => {
    await showItems(observedOnly());
    expect(screen.queryByText('全部正常')).toBeNull();
    const strip = screen.getByRole('region', { name: '1 项未知 · 1 项需关注' });
    const items = within(strip).getAllByRole('listitem');
    expect(items.map((item) => item.querySelector('.strip-text')?.textContent)).toEqual([
      '邮件 › 摘要：无法连接',
      '个人网站：HTTP 状态异常',
    ]);
    // An observed item of an entry opens the entry's page.
    expect(within(items[0]!).getByRole('link')).toHaveAttribute('href', '#/apps/todofy');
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
    await showItems({ ...base, home });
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
    await showItems({ ...base, home: { ...base.home, ...fresh } });
    expect(screen.getByRole('region', { name: /^尚未完成巡检 ?· 下次巡检 01:30$/ })).toBeInTheDocument();
    expect(screen.queryByText('全部正常')).toBeNull();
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
    await showItems({ ...base, home });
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

  it('stays off 总览, 用量 and 发布: trouble there is the colour of the part it is in', async () => {
    freezeClock();
    serve(oneWarning());
    for (const [hash, region] of [
      ['#/', '整个系统现在怎么转'],
      ['#/usage', '每项额度用了多少'],
      ['#/releases', '谁在什么时候上线'],
    ] as const) {
      const { unmount } = renderApp(hash);
      await screen.findByRole('region', { name: region });
      expect(document.querySelector('.strip'), hash).toBeNull();
      unmount();
    }
  });
});
