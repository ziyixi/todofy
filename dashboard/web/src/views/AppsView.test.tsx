import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { AttentionItem, OpsStatus } from '../../../worker/src/api-types.ts';
import {
  degradedApps,
  healthy,
  NOW,
  PLATFORM_OPS_KEY,
  status,
  todofyUnreachable,
  withCodex,
  type Scenario,
} from '../test/fixtures';
import { appRecord, backupOverview, backupStatus, itemSummary } from '../test/ops-fixtures';
import {
  freezeClock,
  installAuthenticator,
  json,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  PATHS,
  type Call,
} from '../test/harness';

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
  it('lists every app by group as a card opening the app (详情 opens its page), Home itself under 平台, from the home view only', async () => {
    freezeClock();
    const calls = serve(healthy());
    renderApp('#/apps');
    expect(await screen.findByRole('heading', { level: 1, name: '应用' })).toBeInTheDocument();
    const apps = await screen.findByRole('region', { name: '邮件' });
    // A card opens the app itself; its 详情 link opens the app's page here.
    // Its name holds what it shows, the description included.
    const mail = await within(apps).findByRole('link', { name: /^邮件 › 收件，.+：正常，今日收件 37，打开应用$/ });
    expect(mail).toHaveAttribute('href', 'https://mail-hero.ziyixi.science/');
    expect(within(apps).getByRole('link', { name: '详情：邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
    // One card grid at every width; the description is the one extra, two lines at most on a phone (base.css .card-desc).
    expect(within(apps).getByRole('list', { name: '邮件' })).toHaveClass('grid', 'grid-narrow');
    expect(mail.querySelector('.card-desc')).toHaveTextContent(/\S/);
    // Each card says what the app is (the registry's description) and never a made-up green: Storage's is its own status.
    const platform = screen.getByRole('region', { name: '平台' });
    expect(within(platform).getByRole('link', { name: /^存储，.+：正常，打开应用$/ })).toHaveAttribute(
      'href',
      'https://storage.ziyixi.science/',
    );
    expect(within(platform).getByRole('link', { name: /^个人网站，.+：正常，响应 180 ms/ })).toBeInTheDocument();
    expect(within(platform).getByRole('link', { name: /^网站同步，.+：/ })).toHaveAttribute(
      'href',
      '#/apps/notion-publish',
    );
    // Its only link to Home is Home's own card, the last of its group.
    expect(within(platform).getAllByRole('link').at(-1)).toHaveAttribute('href', '#/apps/home');
    // The owner's groups, in one order everywhere; how each stands beside its name.
    const headings = screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent);
    expect(headings.slice(1)).toEqual(['做事', '邮件', '信息', '钱', '平台']);
    expect(apps).toHaveTextContent(/^邮件\d 个，都正常/);
    // Home itself is judged from the view's last tick (the home view has no entry for it), never 未知 once it ticked.
    expect(within(platform).getByRole('link', { name: /^个人控制台，.+：正常，查看应用页$/ })).toBeInTheDocument();
    // The home view, and the inbox once for the 事项 badge.
    await waitFor(() =>
      expect(calls.map((call) => call.path).sort()).toEqual([PATHS.home, PATHS.inbox, PATHS.registry]),
    );
  });

  it("shows an app's page: its status and three numbers, then 信号、操作、备份、用量、历史事项", async () => {
    freezeClock();
    const calls = serve(withRecord());
    renderApp('#/apps/mail-hero');
    expect(await screen.findByRole('heading', { level: 1, name: '邮件 › 收件' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '全部应用' })).toHaveAttribute('href', '#/apps');
    expect(screen.getByRole('link', { name: '打开 邮件 › 收件（新标签页）' })).toHaveAttribute(
      'href',
      'https://mail-hero.ziyixi.science/',
    );
    // Its own number, today's requests of its Worker, its open items (the record's, once read).
    const numbers = await screen.findByLabelText('邮件 › 收件的数字');
    await waitFor(() =>
      expect(
        within(numbers)
          .getAllByRole('term')
          .map((term) => term.textContent),
      ).toEqual(['今日收件', '今日请求', '未关闭事项']),
    );
    expect(
      within(numbers)
        .getAllByRole('definition')
        .map((value) => value.textContent),
    ).toEqual(['37', '268', 'UTC 今天', '1']);
    for (const name of ['信号', '操作', '备份', '用量', '历史事项', '这个应用'])
      expect(screen.getByRole('region', { name })).toBeInTheDocument();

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

    const backups = within(screen.getByRole('region', { name: '备份' }));
    expect(backups.getByText('正常')).toBeInTheDocument();
    expect(backups.getByRole('link', { name: '全部备份 →' })).toHaveAttribute('href', '#/backups');
    const usage = within(screen.getByRole('region', { name: '用量' }));
    expect(usage.getByRole('table', { name: 'Worker' })).toHaveTextContent('mail-hero');
    expect(usage.getByRole('table', { name: '存储' })).toHaveTextContent('mail-hero 邮件存储');
    const items = within(screen.getByRole('region', { name: '历史事项' }));
    expect(
      items
        .getAllByRole('link')
        .filter((link) => /^M-/.test(link.textContent ?? ''))
        .map((link) => link.getAttribute('href')),
    ).toEqual(['#/items/M-4', '#/items/M-17']);
    expect(items.getByText('已关闭')).toBeInTheDocument();
    const about = within(screen.getByRole('region', { name: '这个应用' }));
    expect(about.getByText('ops-v1 状态接口')).toBeInTheDocument();
    expect(about.getByText('经 Cloudflare Access')).toBeInTheDocument();
    expect(about.getByRole('link', { name: '邮件 → 任务' })).toHaveAttribute('href', '#/flows/mail-to-task');
    // Its level is Home's word, the same as its card's; the app's own word adds nothing here.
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
    expect(await within(screen.getByRole('region', { name: '备份' })).findByText('上次失败')).toBeInTheDocument();
    expect(await screen.findByRole('region', { name: '通行密钥' })).toBeInTheDocument();
    // Its level from its last tick; nothing of its own is wrong, and 上次备份 is one of its numbers.
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '个人控制台' }).parentElement).toHaveTextContent('正常'),
    );
    expect(within(screen.getByRole('region', { name: '信号' })).getByText('没有活动信号。')).toBeInTheDocument();
    expect(
      within(screen.getByLabelText('个人控制台的数字'))
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toContain('上次备份');
  });

  it("shows on Home's own page the public key Home signs VPS operations with, and copies it as one entry of the daemon's keys", async () => {
    freezeClock();
    // user-event's own clipboard stands in for the browser's.
    const user = userEvent.setup();
    serve(healthy());
    renderApp('#/apps/home');
    const key = within(await screen.findByRole('region', { name: 'VPS 运维签名' }));
    expect(await key.findByText(PLATFORM_OPS_KEY.key_id)).toBeInTheDocument();
    expect(key.getByText(PLATFORM_OPS_KEY.public_key)).toBeInTheDocument();
    expect(key.getByText(/私钥只留在 Home，不进备份/)).toBeInTheDocument();
    await user.click(key.getByRole('button', { name: '复制公钥' }));
    expect(await key.findByText('已复制')).toBeInTheDocument();
    expect(await navigator.clipboard.readText()).toBe(
      `{"${PLATFORM_OPS_KEY.key_id}":"${PLATFORM_OPS_KEY.public_key}"}`,
    );
  });

  it("replaces the VPS signing key on Home's own page only with a passkey proof for exactly the key shown", async () => {
    const next = {
      ...PLATFORM_OPS_KEY,
      key_id: 'home_ba9876543210',
      public_key: 'bmV3LXN5bnRoZXRpYy1wdWJsaWMta2V5LWZvci11aQA',
    };
    const rotations: Call[] = [];
    const assertions: Call[] = [];
    installAuthenticator();
    freezeClock();
    serve(healthy(), (call) => {
      if (call.path === '/api/v1/platformOpsKey:rotate') {
        rotations.push(call);
        return json(next);
      }
      if (call.path.endsWith(':startPasskeyAssertion')) assertions.push(call);
      return passkeyAnswer(call) ?? json({});
    });
    const user = userEvent.setup();
    renderApp('#/apps/home');
    const key = within(await screen.findByRole('region', { name: 'VPS 运维签名' }));
    await user.click(await key.findByRole('button', { name: '更换密钥' }));
    const dialog = screen.getByRole('dialog', { name: '更换 VPS 运维签名密钥' });
    expect(dialog).toHaveTextContent(PLATFORM_OPS_KEY.key_id);
    await user.click(within(dialog).getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(rotations).toHaveLength(1));
    expect(JSON.parse(assertions[0]?.body ?? '{}')).toEqual({
      purpose: { kind: 'rotate_platform_ops_key', key_id: PLATFORM_OPS_KEY.key_id },
    });
    expect(JSON.parse(rotations[0]?.body ?? '{}')).toMatchObject({
      proof: SECRET,
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect(await key.findByText(next.key_id)).toBeInTheDocument();
    expect(key.getByText(/已换成新密钥/)).toBeInTheDocument();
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
    const signals = within(screen.getByRole('region', { name: '信号' }));
    const rows = signals.getAllByRole('listitem');
    expect(rows.map((row) => row.querySelector('.row-title')?.textContent)).toEqual(['定时检查已停止', '上次备份失败']);
    expect(within(rows[1] as HTMLElement).getByRole('button', { name: '关闭本次提醒' })).toBeInTheDocument();
    // The strip's reminders of Home's own lead to this page.
    const strip = screen.getByRole('region', { name: '2 项需关注' });
    expect(
      within(strip)
        .getAllByRole('link', { name: /^查看：/ })
        .map((link) => link.getAttribute('href')),
    ).toEqual(['#/apps/home', '#/apps/home']);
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

  it('leaves 上次备份 out of the numbers of an app whose status shows it reports none', async () => {
    freezeClock();
    serve(withCodex());
    renderApp('#/apps/codex-gateway');
    const numbers = await screen.findByLabelText('Codex 推理的数字');
    await waitFor(() =>
      expect(
        within(numbers)
          .getAllByRole('term')
          .map((term) => term.textContent),
      ).toEqual(['未关闭事项', '活动信号']),
    );
  });

  it("keeps an unmonitored app's page honest, and says when the registry has no such app", async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/apps/platform-runtime');
    expect(await screen.findByText('这个应用没有接入监控，Home 不读它的状态。')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '备份' })).getByText('没有报告')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: '这个应用' })).getByText('未接入监控')).toBeInTheDocument();

    renderApp('#/apps/no-such-app');
    expect(await screen.findByText('找不到应用「no-such-app」：注册表里没有它。')).toBeInTheDocument();
  });

  it("reads Storage and the Newsletter console from their own Ops entrypoints: their status, Storage's numbers in Chinese", async () => {
    freezeClock();
    serve(healthy());
    const first = renderApp('#/apps/storage');
    expect(
      await within(await screen.findByRole('region', { name: '这个应用' })).findByText('ops-v1 状态接口'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '存储' }).parentElement).toHaveTextContent('正常'),
    );
    expect(await within(screen.getByRole('region', { name: '操作' })).findByText('从回收区恢复')).toBeInTheDocument();
    const backup = screen.getByRole('region', { name: '备份' });
    expect(backup).not.toHaveTextContent('backup_age_seconds');
    expect(screen.queryByText('total_bytes')).toBeNull();
    first.unmount();

    renderApp('#/apps/newsletter-console');
    expect(
      await within(await screen.findByRole('region', { name: '这个应用' })).findByText('ops-v1 状态接口'),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1, name: '每日简报' }).parentElement).toHaveTextContent('正常'),
    );
  });

  it('opens from a reminder about an app: the strip links to its page', async () => {
    freezeClock();
    serve(todofyUnreachable());
    renderApp('#/apps');
    const strip = await screen.findByRole('region', { name: '1 项故障' });
    expect(within(strip).getByRole('link', { name: /^查看：邮件 › 摘要：/ })).toHaveAttribute('href', '#/apps/todofy');
  });
});
