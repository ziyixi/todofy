import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { freezeClock, openPart, renderApp, serve } from '../test/harness';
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
  // The inbox is read too once its switches are there.
  await screen.findByRole('button', { name: '开关' });
  await openPart(/^提醒/);
}

/** Home's own reminders under 事项's 明细 (components/AttentionStrip.tsx). */
describe('提醒', () => {
  it('shows one quiet line when everything is fine', async () => {
    await showItems(healthy());
    const strip = screen.getByRole('region', { name: /^全部正常 ?· 下次巡检 01:30$/ });
    expect(within(strip).queryByRole('list')).toBeNull();
  });

  it('never says 全部正常 over what the inbox has for the owner: it counts it and links to those items', async () => {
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
    expect(link).toHaveAttribute('href', '#/items/state/needs_owner');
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

  it('counts what waits for the owner beside the reminders, so the two never contradict each other', async () => {
    await showItems({
      ...oneWarning(),
      inbox: opsInbox({
        needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' }), itemSummary({ name: 'opsItems/M-19' })],
      }),
    });
    const strip = await screen.findByRole('region', { name: '1 项需关注' });
    expect(await within(strip).findByRole('link', { name: '3 件需要你处理' })).toHaveAttribute(
      'href',
      '#/items/state/needs_owner',
    );
  });

  it('counts no item whose condition recovered: 全部正常 stays', async () => {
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

  it('counts no security item whose condition recovered either: Home closes it by itself', async () => {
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
  });

  // The Worker lists the live items first: what it left out recovered too once its list holds a recovered item.
  const cut: [string, ReturnType<typeof itemSummary>[], number][] = [
    [
      'ends with recovered items, so the ones left out recovered too',
      [
        ...Array.from({ length: 18 }, (_, n) => itemSummary({ name: `opsItems/M-${String(n + 1)}` })),
        itemSummary({ name: 'opsItems/M-31', active: false }),
        itemSummary({ name: 'opsItems/M-32', active: false }),
      ],
      18,
    ],
    [
      'holds live items only, so the ones left out count as live',
      Array.from({ length: 20 }, (_, n) => itemSummary({ name: `opsItems/M-${String(n + 1)}` })),
      23,
    ],
  ];
  it.each(cut)('reads a cut list that %s', async (_name, items, count) => {
    await showItems({ ...healthy(), inbox: opsInbox({ needs_owner: items, needs_owner_omitted: 3 }) });
    expect(
      screen.getByRole('region', { name: new RegExp(`^有 ${String(count)} 件需要你处理 ?· 下次巡检 01:30$`) }),
    ).toBeInTheDocument();
  });

  it('shows one warning, without a sentence that fits every code', async () => {
    await showItems(oneWarning());
    const strip = screen.getByRole('region', { name: '1 项需关注' });
    const item = within(strip).getByRole('listitem');
    expect(item).toHaveTextContent('邮件 → 任务 › Todofy 摘要：模型预算超过 80%（82%） · 开始于 昨天 11:20');
    expect(within(item).getAllByRole('link')[0]).toHaveAttribute('href', '#/flows/mail-to-task/consume');
    // A code without guidance of its own gets none.
    expect(within(item).queryByText(/下一步/)).toBeNull();
  });

  it('links a stale backup to the page of its app, and spells the reason out', async () => {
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
    expect(within(strip).getByText(/没有新的完整成功备份记录/)).toBeVisible();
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

  it('renders control_unavailable_count notice, held badges, and expand/collapse toggle in one list', async () => {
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
          { entry: 'todofy', code: 'owner_shed', target: { view: 'ops' as const, entry: 'todofy' } },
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
    // The guard's code for a pause the owner made is no reminder's code, and has words of its own.
    expect(tags).toHaveTextContent('（手动降载）');
    expect(tags).not.toHaveTextContent('owner_shed');
  });

  it('opens by itself while there is one, and stays off every other page: trouble there is the colour of its part', async () => {
    freezeClock();
    serve(oneWarning());
    const items = renderApp('#/items');
    expect(await screen.findByRole('button', { name: '提醒 1' })).toHaveAttribute('aria-pressed', 'true');
    items.unmount();
    for (const [hash, region] of [
      ['#/', '整个系统现在怎么转'],
      ['#/apps', '每个应用的两周'],
      ['#/flows', '每条流程走到哪一段'],
      ['#/usage', '每项额度用了多少'],
      ['#/backups', '每份备份有多新'],
      ['#/releases', '谁在什么时候上线'],
    ] as const) {
      const { unmount } = renderApp(hash);
      await screen.findByRole('region', { name: region });
      expect(document.querySelector('.strip'), hash).toBeNull();
      unmount();
    }
  });
});
