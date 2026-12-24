import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AttentionItem, OpsStatus } from '../../../worker/src/api-types.ts';
import { analyticsUnavailable, degradedApps, healthy, NOW, status, withCodex, type Scenario } from '../test/fixtures';
import { appRecord, backupOverview, backupStatus, itemSummary } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  instead,
  json,
  openPart,
  passkeyAnswer,
  pending,
  renderApp,
  SECRET,
  serve,
  PATHS,
} from '../test/harness';
import { levels, releaseHistory, systemOverview } from '../test/overview-fixtures';

it('waits for the owner before asking for a proof and queuing the exact Storage batch', async () => {
  installAuthenticator();
  const path = '/api/v1/opsInbox:restoreStorageBatch';
  const calls = serve(healthy(), (call) =>
    call.path === path ? json({ run_id: 'op-synthetic' }) : (passkeyAnswer(call) ?? apiError(404, 'not_found')),
  );
  const batch = 'tasks-copies:sample-1';
  renderApp(`#/apps/storage/restore/${batch}`);
  const question = await screen.findByRole('dialog', { name: '移回这批文件？' });
  expect(question).toHaveTextContent('tasks-copies');
  expect(question).toHaveTextContent('sample-1');
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  const user = userEvent.setup();
  await user.click(within(question).getByRole('button', { name: '确认移回' }));
  await waitFor(() => expect(question).toHaveTextContent('已排队'));
  const assertion = calls.find((call) => call.path.endsWith(':startPasskeyAssertion'));
  expect(JSON.parse(assertion?.body ?? '{}')).toEqual({ purpose: { kind: 'restore_trash', batch } });
  const queued = calls.filter((call) => call.path === path);
  expect(queued).toHaveLength(1);
  const sent = JSON.parse(queued[0]?.body ?? '{}') as Record<string, unknown>;
  expect(sent).toMatchObject({ batch, proof: SECRET });
  expect(sent['request_id']).toMatch(/^[\da-f-]{36}$/);
});

it('can leave a restore link without a proof or a write', async () => {
  const calls = serve(healthy());
  renderApp('#/apps/storage/restore/tasks-copies:sample-1');
  const question = await screen.findByRole('dialog', { name: '移回这批文件？' });
  await userEvent.setup().click(within(question).getByRole('button', { name: '取消' }));
  await waitFor(() => expect(question).not.toBeInTheDocument());
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

/** A reminder with its control (a name and an etag; `n` tells their synthetic ids apart), as the Worker's strip gives it. */
function reminder(
  n: number,
  source: string,
  code: string,
  target: AttentionItem['target'],
  patch: Partial<AttentionItem> = {},
): AttentionItem {
  return {
    name: `attentionItems/synthetic-${String(n)}`,
    etag: `a1-0d8f7a9e-1c2b-4d3e-8f4a-${String(n).padStart(12, '0')}`,
    source,
    code,
    severity: 'warning',
    since: '2026-09-29T15:10:00.000Z',
    metrics: {},
    target,
    ...patch,
  };
}

/** `scenario` with the same strip (and last tick) in every view, as the Worker serves them. */
function withStrip(scenario: Scenario, items: AttentionItem[], lastTickAt?: string): Scenario {
  const patch = <V extends Scenario['home'] | Scenario['ops'] | Scenario['flows'] | Scenario['cloudflare']>(
    view: V,
  ): V => ({
    ...view,
    attention: {
      ...view.attention,
      level: items.some((item) => item.severity === 'critical') ? 'critical' : 'warning',
      items,
    },
    ...(lastTickAt === undefined ? {} : { refresh: { ...view.refresh, last_tick_at: lastTickAt } }),
  });
  return {
    ...scenario,
    home: patch(scenario.home),
    ops: patch(scenario.ops),
    flows: patch(scenario.flows),
    cloudflare: patch(scenario.cloudflare),
  };
}

/** mail-hero's record: backup_now ran twice (the latest for M-4), one item of its in any state. */
function withRecord(): Scenario {
  const record = appRecord('mail-hero');
  return {
    ...healthy(),
    records: {
      'mail-hero': {
        ...record,
        operations: record.operations.map((operation) =>
          operation.id !== 'backup_now'
            ? operation
            : {
                ...operation,
                runs: [
                  {
                    run_id: 'op-synthetic-2',
                    via: 'ops',
                    item: 'opsItems/M-4',
                    state: 'succeeded',
                    code: null,
                    at: '2026-09-29T15:00:00.000Z',
                    finished_at: '2026-09-29T15:05:00.000Z',
                  },
                  {
                    run_id: 'op-synthetic-1',
                    via: 'home',
                    item: null,
                    state: 'refused',
                    code: 'daily_cap',
                    at: '2026-09-28T09:00:00.000Z',
                    finished_at: '2026-09-28T09:00:00.000Z',
                  },
                ],
              },
        ),
        items: [
          itemSummary({
            name: 'opsItems/M-4',
            state: 'closed',
            conclusion: null,
            recommendation: null,
            code: 'backup_stale',
          }),
          itemSummary(),
        ],
        items_omitted: 0,
      },
    },
  };
}

/** A time as the wire profile writes it (the client writes every answer back so). */
const wireTime = (ms: number): string => new Date(ms).toISOString().replace('.000Z', 'Z');

describe('应用', () => {
  it('draws every app over two weeks on one chart, by group, and who leads in requests, trouble and releases', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(healthy());
    renderApp('#/apps');
    expect(await screen.findByRole('heading', { level: 1, name: '应用' })).toBeInTheDocument();
    const chart = within(await screen.findByRole('region', { name: '每个应用的两周' }));
    // Every app of the registry is a row, Home itself under 平台 too; its name opens its page here.
    for (const name of ['邮件 › 收件', '存储', '个人网站', '网站同步', '个人控制台'])
      expect((await chart.findAllByRole('button', { name: new RegExp(`^${name}`) })).length, name).toBeGreaterThan(0);
    const facts = document.querySelector('.pc-facts');
    expect(facts).toHaveTextContent(/应用 \d+ 个/);
    for (const name of ['今天谁的请求最多', '两周里谁不顺', '两周里谁上线最多'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    await waitFor(() =>
      expect(calls.map((call) => call.path)).toEqual(
        expect.arrayContaining([PATHS.home, PATHS.registry, PATHS.systemOverview, PATHS.releaseHistory]),
      ),
    );
    await user.click(chart.getAllByRole('button', { name: /^邮件 › 收件/ })[0] as HTMLElement);
    expect(window.location.hash).toBe('#/apps/mail-hero');
  });

  it('counts Home itself as broken once its checks stopped, and says since when', async () => {
    freezeClock();
    const stale = reminder(1, 'dashboard', 'tick_stale', { view: 'ops' }, { severity: 'critical' });
    serve(withStrip(healthy(), [stale], '2026-09-29T06:46:00.000Z'));
    renderApp('#/apps');
    expect(await screen.findByText('定时检查从昨天 14:46 起没有运行，下面是那时的数据。')).toBeInTheDocument();
    expect(document.querySelector('.pc-facts')).toHaveTextContent('1 个中断');
  });

  it('says nothing of who leads while the answers are not read, never that nobody does', async () => {
    freezeClock();
    const base = { ...healthy(), systemOverview: null, releaseHistory: null };
    // No usage was ever read: the Worker answers, with no requests in it.
    serve({ ...base, cloudflare: analyticsUnavailable().cloudflare });
    renderApp('#/apps');
    for (const name of ['今天谁的请求最多', '两周里谁不顺', '两周里谁上线最多'])
      await waitFor(() => expect(screen.getByRole('region', { name })).toHaveTextContent('读不到，过一会儿再看。'));
    expect(screen.queryByText(/两周里都正常|还没有上线的记录|今天还没有请求/)).toBeNull();
    expect(document.querySelector('.pc-facts')).toHaveTextContent('今天的请求 —');
  });

  it('says that nobody leads once the answers are read and hold nothing', async () => {
    freezeClock();
    serve({
      ...healthy(),
      systemOverview: systemOverview({ entries: [{ id: 'todofy', levels: levels(), episodes: [] }] }),
      releaseHistory: releaseHistory({ commits: [] }),
    });
    renderApp('#/apps');
    expect(await screen.findByText('两周里都正常。')).toBeInTheDocument();
    expect(await screen.findByText('还没有上线的记录。')).toBeInTheDocument();
  });

  it("shows an app's page beside the list of all of them: its facts, two weeks, three cards, and 明细 one part at a time", async () => {
    freezeClock();
    const calls = serve(withRecord());
    renderApp('#/apps/mail-hero');
    expect(await screen.findByRole('heading', { level: 1, name: '邮件 › 收件' })).toBeInTheDocument();
    // The way from one app to the next: every app by group, this one marked.
    const rail = within(screen.getByRole('navigation', { name: '应用' }));
    expect(rail.getByRole('link', { name: '全部应用' })).toHaveAttribute('href', '#/apps');
    expect(rail.getByRole('link', { name: /邮件 › 收件$/ })).toHaveAttribute('aria-current', 'page');
    expect(rail.getByRole('link', { name: /个人控制台$/ })).toHaveAttribute('href', '#/apps/home');
    expect(screen.getByRole('link', { name: '打开 邮件 › 收件（新标签页）' })).toHaveAttribute(
      'href',
      'https://mail-hero.ziyixi.science/',
    );
    // Its own number, today's requests of its Worker, its open items (the record's, once read), its signals.
    const facts = document.querySelector('.pc-facts') as HTMLElement;
    await waitFor(() => expect(facts).toHaveTextContent('未关闭事项 1'));
    expect(facts).toHaveTextContent('今日收件 37');
    expect(facts).toHaveTextContent('今天的请求 268');
    for (const name of ['这两周', '上次备份', '今天的错误', '上次上线', '明细'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    const parts = within(within(screen.getByRole('region', { name: '明细' })).getByRole('group', { name: '明细' }));
    expect(parts.getAllByRole('button').map((part) => part.textContent)).toEqual([
      '操作',
      '信号',
      '用量',
      '历史事项',
      '备份',
      '这个应用',
    ]);

    const operations = within(screen.getByRole('region', { name: '操作' }));
    const backup = operations
      .getAllByRole('listitem')
      .find((row) => row.textContent?.startsWith('立即备份')) as HTMLElement;
    expect(backup).toHaveTextContent('T1 · 无需批准');
    expect(backup).toHaveTextContent('重复运行无害 · 每天最多 1 次');
    const runs = within(within(backup).getByRole('list', { name: '立即备份的最近运行' })).getAllByRole('listitem');
    expect(runs.map((run) => run.textContent)).toEqual([
      '9月29日 23:00 · Agent · 成功 · M-4',
      '9月28日 17:00 · 你在 Home 上 · 被拒绝（今天的次数已用完）',
    ]);
    expect(within(runs[0] as HTMLElement).getByRole('link', { name: 'M-4' })).toHaveAttribute('href', '#/items/M-4');
    // The guard's shed is the one operation the owner runs here (OverrideGuard); the others run through an item's plan.
    expect(operations.getByRole('button', { name: '邮件 › 收件：延后 24 小时' })).toBeInTheDocument();
    expect(operations.queryByRole('button', { name: /立即备份/ })).toBeNull();

    // One part at a time: the others wait behind their names.
    expect(screen.queryByRole('region', { name: '用量' })).toBeNull();
    await openPart('备份');
    const backups = within(screen.getByRole('region', { name: '备份' }));
    expect(backups.getByText('正常')).toBeInTheDocument();
    expect(backups.getByRole('link', { name: '全部备份 →' })).toHaveAttribute('href', '#/backups');
    await openPart('用量');
    const usage = within(screen.getByRole('region', { name: '用量' }));
    expect(usage.getByRole('table', { name: 'Worker' })).toHaveTextContent('mail-hero');
    expect(usage.getByRole('table', { name: '存储' })).toHaveTextContent('mail-hero 邮件存储');
    await openPart('历史事项');
    const items = within(screen.getByRole('region', { name: '历史事项' }));
    expect(items.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      expect.arrayContaining(['#/items/M-4', '#/items/M-17']),
    );
    expect(items.getByText('已关闭')).toBeInTheDocument();
    await openPart('这个应用');
    const about = within(screen.getByRole('region', { name: '这个应用' }));
    expect(about.getByText('ops-v1 状态接口')).toBeInTheDocument();
    expect(about.getByText('经 Cloudflare Access')).toBeInTheDocument();
    expect(about.getByRole('link', { name: '邮件 → 任务' })).toHaveAttribute('href', '#/flows/mail-to-task');
    // Its level is Home's word, the same as the list's; the app's own word adds nothing here.
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '邮件 › 收件' }).parentElement).toHaveTextContent('正常'),
    );
    expect(screen.queryByText(/^应用自报/)).toBeNull();
    expect(calls.filter((call) => call.path === `${PATHS.appRecords}mail-hero`)).toHaveLength(1);
  });

  it("says on an app's page what its card and its reminder say when Home's own check fails beside an ok app", async () => {
    freezeClock();
    const base = healthy();
    const linksOk = {
      ...status.mailHeroOk,
      app: 'links',
      health: 'ok',
      signals: [],
      last_backup_at: null,
    } as unknown as OpsStatus;
    const scenario = withStrip(
      {
        ...base,
        home: {
          ...base.home,
          entries: base.home.entries.map((entry) =>
            entry.id === 'links'
              ? { ...entry, level: 'critical', reason: 'timeout', consecutive_failures: 2, metric: null }
              : entry,
          ),
        },
        ops: {
          ...base.ops,
          apps: [
            ...base.ops.apps,
            {
              entry: 'links',
              reachable: true,
              checked_at: '2026-09-29T16:30:01.000Z',
              error: null,
              consecutive_failures: 0,
              status: linksOk,
              status_at: '2026-09-29T16:30:01.000Z',
            },
          ],
        },
      },
      [
        reminder(
          1,
          'links',
          'timeout',
          { view: 'home', entry: 'links' },
          { severity: 'critical', observed: 'critical', since: null },
        ),
      ],
    );
    serve(scenario);
    renderApp('#/apps/links');
    const head = (await screen.findByRole('heading', { level: 1, name: '短链接' })).parentElement as HTMLElement;
    await waitFor(() => expect(head).toHaveTextContent('故障'));
    expect(head).toHaveTextContent('请求超时');
    expect(within(head).getByText('应用自报：正常')).toBeInTheDocument();
    const signals = within(screen.getByRole('region', { name: '信号' }));
    const row = signals
      .getAllByRole('listitem')
      .find((item) => item.textContent?.startsWith('请求超时')) as HTMLElement;
    expect(within(row).getByRole('button', { name: '关闭本次提醒' })).toBeInTheDocument();
    expect(signals.queryByText('没有活动信号。')).toBeNull();
  });

  it("names an app's signal metrics and counters in Chinese and keeps unnamed keys folded under 原始计数", async () => {
    freezeClock();
    const base = degradedApps();
    // The contract's Todofy budget signal, plus a metric and a counter this build has no name for.
    const todofy: OpsStatus = {
      ...status.todofyDegraded,
      signals: status.todofyDegraded.signals.map((signal) =>
        signal.code === 'gemini_budget_80'
          ? { ...signal, metrics: { ...signal.metrics, synthetic_new_metric: 7 } }
          : signal,
      ),
      counters: { ...status.todofyDegraded.counters, synthetic_new_counter: 3 },
    };
    serve({
      ...base,
      ops: {
        ...base.ops,
        apps: base.ops.apps.map((app) => (app.entry === 'todofy' ? { ...app, status: todofy } : app)),
      },
    });
    renderApp('#/apps/todofy');
    await openPart('信号');
    const signals = await screen.findByRole('region', { name: '信号' });
    const budget = (await within(signals).findByText('模型预算超过 80%')).closest('li') as HTMLElement;
    const metrics = within(budget).getByRole('list', { name: '指标' });
    expect(metrics).toHaveTextContent(/^已用 token 2,460,000预留 token 12,000token 预算 3,000,000比例 82.4%$/);
    const raw = within(budget)
      .getByText(/^原始计数/)
      .closest('details') as HTMLElement;
    expect(raw).not.toHaveAttribute('open');
    expect(raw).toHaveTextContent('synthetic_new_metric7');
    // 全部计数 names every counter it knows; the new one only under its own 原始计数.
    const counters = within(signals)
      .getByText(/^全部计数/)
      .closest('details') as HTMLElement;
    expect(within(counters).getByLabelText('计数')).toHaveTextContent('模型已用 token2,460,000');
    expect(within(counters).getByLabelText('计数')).not.toHaveTextContent('synthetic_new_counter');
    expect(within(counters).getByLabelText('原始计数')).toHaveTextContent('synthetic_new_counter3');
    // Outside 原始计数 no key is shown raw.
    for (const code of signals.querySelectorAll('code'))
      expect(code.closest('details')?.querySelector('summary')?.textContent).toMatch(/^原始计数/);
    expect(signals).not.toHaveTextContent(/used_tokens|budget_tokens|reserved_tokens|percent/);
  });

  it('keeps an operation to its title, tier and one line, its long description folded', async () => {
    freezeClock();
    serve(withRecord());
    renderApp('#/apps/mail-hero');
    const operations = within(await screen.findByRole('region', { name: '操作' }));
    const backup = (await operations.findAllByRole('listitem')).find((row) =>
      row.textContent?.startsWith('立即备份'),
    ) as HTMLElement;
    const head = backup.querySelector('.row-head') as HTMLElement;
    expect(head).toHaveTextContent('立即备份T1 · 无需批准');
    const fold = backup.querySelector('details') as HTMLElement;
    expect(fold).not.toHaveAttribute('open');
    expect(fold.querySelector('summary')).toHaveTextContent('说明与最近 2 次运行');
    // The description and the runs are in the fold; the summary line is outside it.
    const record = appRecord('mail-hero').operations.find((operation) => operation.id === 'backup_now');
    expect(fold).toHaveTextContent(record?.description ?? '');
    expect(within(backup).getByText('重复运行无害 · 每天最多 1 次').closest('details')).toBeNull();
  });

  it('sends the guard override from the app page, confirmed first', async () => {
    freezeClock();
    const scenario = healthy();
    const calls = serve(scenario, () => json({ guard: scenario.ops.guard }));
    renderApp('#/apps/todofy');
    const user = userEvent.setup();
    await openPart('操作');
    await user.click(await screen.findByRole('button', { name: '邮件 › 摘要：延后 24 小时' }));
    const dialog = screen.getByRole('dialog', { name: '邮件 › 摘要：延后非关键工作？' });
    await user.click(within(dialog).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
    expect(JSON.parse(calls.find((call) => call.method === 'POST')?.body ?? '{}')).toMatchObject({
      app: 'todofy',
      level: 'shed',
    });
  });

  it("shows an app's second copy and newest verification under 备份, never their counters as numbers", async () => {
    freezeClock();
    const base = healthy();
    const mail = status.mailHeroOk.last_backup_at as string;
    const copied = Date.parse(mail) + 60_000;
    const apps = base.ops.apps.map((card) =>
      card.entry !== 'mail-hero' || card.status === null
        ? card
        : {
            ...card,
            status: {
              ...card.status,
              counters: {
                ...card.status.counters,
                second_copy_at_ms: copied,
                second_copy_backup_at_ms: Date.parse(mail),
              },
            },
          },
    );
    const calls = serve({
      ...base,
      ops: { ...base.ops, apps },
      overview: backupOverview([
        {
          entry: 'mail-hero',
          status_at: NOW.toISOString(),
          backup: {
            name: 'backupStatus',
            last_backup_time: mail,
            second_copy: { copy_time: wireTime(copied), backup_time: mail },
          },
        },
      ]),
    });
    renderApp('#/apps/mail-hero');
    await openPart('备份');
    const backups = within(await screen.findByRole('region', { name: '备份' }));
    const copy = (await backups.findByText('第二副本')).closest('.fact') as HTMLElement;
    expect(copy.querySelector('time')).toHaveAttribute('dateTime', wireTime(copied));
    expect(copy).not.toHaveTextContent(/失败|过旧/);
    expect(backups.queryByText('备份校验')).toBeNull();
    // Its counters are that fact, not numbers among 全部计数 (named or raw).
    expect(screen.queryByText(/second_copy|第二副本完成时间/)).toBeNull();
    expect(calls.filter((call) => call.path === PATHS.backupOverview)).toHaveLength(1);
  });

  it("shows Home's own page: the canary run, where its other operations are done, its backup and the passkeys", async () => {
    freezeClock();
    serve({ ...healthy(), backup: backupStatus({ state: 'failed' }) });
    renderApp('#/apps/home');
    expect(await screen.findByRole('heading', { level: 1, name: '个人控制台' })).toBeInTheDocument();
    const operations = within(await screen.findByRole('region', { name: '操作' }));
    expect(await operations.findByRole('button', { name: '立即运行金丝雀' })).toBeInTheDocument();
    expect(
      operations.getAllByRole('link', { name: '在「用量」里做 →' }).map((link) => link.getAttribute('href')),
    ).toEqual(['#/usage', '#/usage']);
    expect(operations.getByRole('link', { name: '在「网站同步」页立即同步 →' })).toHaveAttribute(
      'href',
      '#/apps/notion-publish',
    );
    const switchPlan = operations
      .getAllByRole('listitem')
      .find((row) => row.textContent?.startsWith('切换套餐口径')) as HTMLElement;
    expect(switchPlan).toHaveTextContent('T2 · 需你批准');
    expect(switchPlan).toHaveTextContent('要手动恢复 · 只能由你在 Home 上批准');
    await openPart('备份');
    expect(await within(screen.getByRole('region', { name: '备份' })).findByText('上次失败')).toBeInTheDocument();
    await openPart('通行密钥');
    expect(await screen.findByRole('region', { name: '通行密钥' })).toBeInTheDocument();
    // Its level from its last tick; nothing of its own is wrong, and 上次备份 is one of its cards.
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '个人控制台' }).parentElement).toHaveTextContent('正常'),
    );
    await openPart('信号');
    expect(within(screen.getByRole('region', { name: '信号' })).getByText('没有活动信号。')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: '上次备份' })).toHaveTextContent('上次失败');
  });

  it("shows Home's own conditions on its page: its stopped ticks as its level, its failed backup under 信号", async () => {
    freezeClock();
    serve(
      withStrip(
        { ...healthy(), backup: backupStatus({ state: 'failed' }) },
        [
          reminder(
            1,
            'dashboard',
            'tick_stale',
            { view: 'ops' },
            { since: '2026-09-29T15:00:00.000Z', metrics: { minutes_since: 120 } },
          ),
          reminder(2, 'dashboard', 'backup_failed', { view: 'ops' }),
        ],
        '2026-09-29T15:00:00.000Z',
      ),
    );
    renderApp('#/apps/home');
    const head = (await screen.findByRole('heading', { level: 1, name: '个人控制台' })).parentElement as HTMLElement;
    await waitFor(() => expect(head).toHaveTextContent('故障'));
    expect(head).toHaveTextContent('定时检查已停止');
    await openPart('信号');
    const signals = within(screen.getByRole('region', { name: '信号' }));
    const rows = signals.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.row-title')?.textContent)).toEqual(['定时检查已停止', '上次备份失败']);
    expect(within(rows[1] as HTMLElement).getByRole('button', { name: '关闭本次提醒' })).toBeInTheDocument();
  });

  it("keeps the owner's own controls when the app's record cannot be read", async () => {
    freezeClock();
    serve({ ...healthy(), records: { 'mail-hero': null, home: null } });
    const first = renderApp('#/apps/mail-hero');
    const operations = within(await screen.findByRole('region', { name: '操作' }));
    expect(await operations.findByText(/无法读取操作/)).toBeInTheDocument();
    expect(await operations.findByRole('button', { name: '邮件 › 收件：延后 24 小时' })).toBeInTheDocument();
    first.unmount();

    renderApp('#/apps/home');
    expect(
      await within(await screen.findByRole('region', { name: '操作' })).findByRole('button', {
        name: '立即运行金丝雀',
      }),
    ).toBeInTheDocument();
  });

  it('says of releases, items and copies it could not read that it could not, never that there are none', async () => {
    freezeClock();
    serve({ ...healthy(), releaseHistory: null, records: { 'mail-hero': null }, overview: null });
    renderApp('#/apps/mail-hero');
    await waitFor(() => expect(screen.getByRole('region', { name: '上次上线' })).toHaveTextContent('读不到'));
    expect(screen.getByRole('region', { name: '上次上线' })).not.toHaveTextContent('没有记录到上线');
    const weeks = screen.getByRole('region', { name: '这两周' });
    await waitFor(() => expect(weeks).toHaveTextContent('事项读不到'));
    expect(weeks).toHaveTextContent('上线读不到');
    expect(weeks).not.toHaveTextContent(/(?:上线|事项)没有/);
    expect(screen.getByRole('region', { name: '上次备份' })).toHaveTextContent('第二副本和读回校验 读不到');
    const items = await openPart('历史事项');
    expect(items).toHaveTextContent('无法读取事项：读取失败');
    const backup = await openPart('备份');
    expect(within(backup).getByText('第二副本').closest('.fact')).toHaveTextContent('第二副本读不到');
  });

  it('says that the answers are on their way while they are, not that there is nothing', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.releaseHistory, pending);
    renderApp('#/apps/mail-hero');
    expect(await screen.findByRole('region', { name: '上次上线' })).toHaveTextContent('读取中');
    expect(screen.getByRole('region', { name: '这两周' })).toHaveTextContent('上线读取中');
  });

  it('counts no requests of an app before the usage was read', async () => {
    freezeClock();
    serve({ ...healthy(), cloudflare: analyticsUnavailable().cloudflare });
    renderApp('#/apps/mail-hero');
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '今天的错误' })).toHaveTextContent('还没有读到用量'),
    );
    expect(screen.getByRole('region', { name: '今天的错误' })).not.toHaveTextContent('次请求');
    expect(document.querySelector('.pc-facts')).toHaveTextContent('今天的请求 —');
    expect(await openPart('用量')).toHaveTextContent('还没有读到用量。');
  });

  it('says under 上次备份 that an app reports none when its status shows it does not', async () => {
    freezeClock();
    serve(withCodex());
    renderApp('#/apps/codex-gateway');
    const backup = await screen.findByRole('region', { name: '上次备份' });
    await waitFor(() => expect(backup).toHaveTextContent('这个应用不报告备份'));
    // It is no Worker: no requests of its own today, said plainly.
    expect(document.querySelector('.pc-facts')).not.toHaveTextContent('今天的请求');
    expect(screen.getByRole('region', { name: '今天的错误' })).toHaveTextContent('它不是 Worker');
  });

  it("keeps an unmonitored app's page honest, and says when the registry has no such app", async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/apps/platform-runtime');
    await openPart('信号');
    expect(await screen.findByText('这个应用没有接入监控，Home 不读它的状态。')).toBeInTheDocument();
    await openPart('备份');
    expect(within(screen.getByRole('region', { name: '备份' })).getByText('没有报告')).toBeInTheDocument();
    await openPart('这个应用');
    expect(within(screen.getByRole('region', { name: '这个应用' })).getByText('未接入监控')).toBeInTheDocument();

    renderApp('#/apps/no-such-app');
    expect(await screen.findByText('找不到应用「no-such-app」：注册表里没有它。')).toBeInTheDocument();
  });

  it("reads Storage and the Newsletter console from their own Ops entrypoints: their status, Storage's numbers in Chinese", async () => {
    freezeClock();
    serve(healthy());
    const first = renderApp('#/apps/storage');
    await openPart('这个应用');
    expect(
      await within(await screen.findByRole('region', { name: '这个应用' })).findByText('ops-v1 状态接口'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '存储' }).parentElement).toHaveTextContent('正常'),
    );
    await openPart('操作');
    expect(await within(screen.getByRole('region', { name: '操作' })).findByText('从回收区恢复')).toBeInTheDocument();
    await openPart('备份');
    const backup = screen.getByRole('region', { name: '备份' });
    expect(backup).not.toHaveTextContent('backup_age_seconds');
    expect(screen.queryByText('total_bytes')).toBeNull();
    first.unmount();

    renderApp('#/apps/newsletter-console');
    await openPart('这个应用');
    expect(
      await within(await screen.findByRole('region', { name: '这个应用' })).findByText('ops-v1 状态接口'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '每日简报' }).parentElement).toHaveTextContent('正常'),
    );
  });
});
