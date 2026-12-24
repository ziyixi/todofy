import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import {
  IDS,
  NOW,
  analyticsUnavailable,
  configDrift,
  driftView,
  guardShed,
  healthy,
  quotaRows,
  withWorkers,
  type Scenario,
} from '../test/fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  type Call,
  type Handler,
  PATHS,
} from '../test/harness';
import { usageHistory } from '../test/ops-fixtures';

interface Shown {
  hash?: string;
  other?: Handler;
  /** The part of 明细 to open; Worker is the first shown. */
  part?: '资源' | '配置核对' | '预期窗口' | '套餐';
}

async function showCloudflare(scenario: Scenario | ((call: Call) => Scenario), shown: Shown = {}) {
  freezeClock();
  const calls = serve(scenario, shown.other);
  renderApp(shown.hash ?? '#/usage');
  await screen.findByRole('region', { name: '明细' });
  if (shown.part !== undefined) await openPart(shown.part);
  return calls;
}

const section = (name: string) => screen.getByRole('region', { name });

async function openPart(name: string): Promise<void> {
  const parts = within(section('明细')).getByRole('group', { name: '明细' });
  await userEvent.setup().click(within(parts).getByRole('button', { name }));
}

/** An allowance's row on the first screen. */
const allowance = (name: string) =>
  within(section('每项额度用了多少')).getByRole('button', { name: new RegExp(`^${name}，`) });

/** An allowance's window. */
async function openAllowance(name: string): Promise<HTMLElement> {
  await userEvent.setup().click(allowance(name));
  return screen.findByRole('dialog', { name });
}

/** `scenario` with some allowances changed. */
function withRows(patch: Parameters<typeof quotaRows>[0]): Scenario {
  const base = healthy();
  return {
    ...base,
    cloudflare: { ...base.cloudflare, usage: { ...base.cloudflare.usage, rows: quotaRows(patch) } },
  };
}

describe('用量 on its first screen', () => {
  it('says the plan, whether the allowances last and when they were read, then shows all 14, the fullest first', async () => {
    await showCloudflare(healthy());
    expect(document.querySelector('.pc-facts')).toHaveTextContent('套餐 Workers Free');
    expect(document.querySelector('.pc-facts')).toHaveTextContent('预计 都够用');
    expect(document.querySelector('.pc-facts')).toHaveTextContent('读取于 今天 00:30');
    const rows = within(section('每项额度用了多少')).getAllByRole('button');
    expect(rows).toHaveLength(14);
    expect(allowance('Workers 请求')).toHaveTextContent('712 / 10万 次');
    // Trouble is the colour of its part: nothing on this page lists it.
    expect(screen.queryByRole('region', { name: /全部正常|需关注/ })).toBeNull();
  });

  it('says that the usage was not read, never that nobody asked for anything', async () => {
    await showCloudflare(analyticsUnavailable());
    expect(section('请求是谁用的')).toHaveTextContent('还没有读到用量。');
    expect(section('请求是谁用的')).not.toHaveTextContent('今天还没有请求');
  });

  it("opens an allowance's window: what is used, where it is heading, its days and who used the most", async () => {
    const calls = await showCloudflare(healthy());
    const window_ = await openAllowance('Workers 请求');
    expect(window_).toHaveTextContent('已用 712 次，共 100,000 次（0.7%）。');
    expect(window_).toHaveTextContent('按当前速度线性估算，本 UTC 日结束约 790 次（0.8%）');
    // Top contributors carry their registry names; unknown scripts stay raw.
    const who = within(window_).getByRole('group', { name: 'Workers 请求，谁用得最多' });
    expect(who).toHaveTextContent('mail-hero（邮件 › 收件）');
    expect(who).toHaveTextContent('new-worker');
    await waitFor(() => expect(within(window_).getByRole('group', { name: /，每天的用量$/ })).toBeInTheDocument());
    expect(calls.some((call) => call.path === `${PATHS.usageHistory}?quota=workers_requests&days=28`)).toBe(true);
  });

  it('names D1, Durable Object and R2 contributors from the registry, never by a bare ID', async () => {
    await showCloudflare(healthy());
    const seen: [allowance: string, names: string[], never: string][] = [
      ['D1 读取行数', ['mail-hero 主库 · 邮件 › 收件', '未登记 · 8f14e45f'], IDS.mailHeroDb],
      [
        'Durable Objects 写入行数',
        ['MailCoordinator · 邮件 › 收件', 'TodofyCore · 邮件 › 摘要', 'HomeState · 个人控制台', '未登记 · 01234567'],
        'a87ff679',
      ],
      // Counted per script: named like the Worker rows.
      ['Durable Objects 请求', ['mail-hero（邮件 › 收件）', 'todofy-core（邮件 › 摘要）'], 'a87ff679'],
      [
        'R2 存储',
        ['mail-hero 邮件存储 · 邮件 › 收件', 'todofy 备份 · 邮件 › 摘要', '未登记 · scratch-bucket'],
        'a87ff679',
      ],
    ];
    for (const [name, names, never] of seen) {
      const window_ = await openAllowance(name);
      const who = within(window_).getByRole('group', { name: `${name}，谁用得最多` });
      for (const each of names) expect(who, name).toHaveTextContent(each);
      expect(who, name).not.toHaveTextContent(never);
      await userEvent.setup().click(within(window_).getByRole('button', { name: '关闭' }));
    }
  });

  it('words an unregistered ID in a window as the resource table does (UX-1)', async () => {
    await showCloudflare(healthy(), { part: '资源' });
    for (const [id, text] of [
      [IDS.unknownDb, '未登记 · 8f14e45f'],
      [IDS.unknownNs, '未登记 · 01234567'],
    ] as const)
      expect(within(section('存储与资源')).getByText(text)).toHaveAttribute('title', id);
    expect(screen.queryByText(/^未登记 [^·]/)).toBeNull();
  });

  it('reads a D1, DO or R2 contributor measured without its identifier as 未归类, never as unknown (UX-2)', async () => {
    const unclassified = (kind: 'd1' | 'do' | 'r2', value: number) => ({ name: 'unknown', value, kind });
    await showCloudflare(
      withRows({
        d1_rows_written: {
          breakdown: [
            { name: IDS.mailHeroDb, value: 300, kind: 'd1', resource: 'mail-hero-db' },
            unclassified('d1', 18),
          ],
        },
        do_rows_read: { breakdown: [unclassified('do', 40)] },
        r2_class_a: {
          breakdown: [
            { name: 'mail-hero-store', value: 900, kind: 'r2', resource: 'mail-hero-store' },
            unclassified('r2', 4),
          ],
        },
      }),
    );
    for (const [name, text] of [
      ['D1 写入行数', '未归类 18 行'],
      ['Durable Objects 读取行数', '未归类 40 行'],
      ['R2 A 类操作', '未归类操作 4 次'],
    ] as const) {
      const window_ = await openAllowance(name);
      const who = within(window_).getByRole('group', { name: `${name}，谁用得最多` });
      expect(who).toHaveTextContent(text);
      expect(who).not.toHaveTextContent('unknown');
      await userEvent.setup().click(within(window_).getByRole('button', { name: '关闭' }));
    }
  });

  it('still shows a breakdown stored before the resource join by its raw key', async () => {
    await showCloudflare(withRows({ d1_rows_read: { breakdown: [{ name: IDS.mailHeroDb, value: 5_210 }] } }));
    expect(await openAllowance('D1 读取行数')).toHaveTextContent(IDS.mailHeroDb);
  });

  it('says what is left of the Workers AI neurons, its top models and the provider’s page', async () => {
    await showCloudflare(healthy());
    const window_ = await openAllowance('Workers AI neurons');
    expect(window_).toHaveTextContent('已用 300 neurons，共 10,000 neurons（3%），剩余 9,700 neurons。');
    expect(window_).toHaveTextContent('@cf/meta/llama-3.1-8b-instruct 225 neurons');
    expect(window_).toHaveTextContent('本 UTC 日结束约 423.5 neurons（4.2%）');
    expect(within(window_).getByRole('link', { name: /限额说明/ })).toHaveAttribute(
      'href',
      'https://developers.cloudflare.com/workers-ai/platform/pricing/',
    );
  });

  it('reads a day without AI calls as 0 used with everything left', async () => {
    await showCloudflare(
      withRows({ ai_neurons: { used: 0, percent: 0, projected: 0, projected_percent: 0, breakdown: [] } }),
    );
    expect(allowance('Workers AI neurons')).toHaveTextContent('0 / 1万 neurons');
    const window_ = await openAllowance('Workers AI neurons');
    expect(window_).toHaveTextContent('已用 0 neurons，共 10,000 neurons（0%），剩余 10,000 neurons。');
    expect(window_).not.toHaveTextContent('无数据');
  });

  it("opens an app from the ring: its Workers' requests, and the rest of the apps as one part", async () => {
    await showCloudflare(healthy());
    const ring = section('请求是谁用的');
    expect(ring).toHaveTextContent('712');
    const user = userEvent.setup();
    await user.click(within(ring).getByRole('button', { name: '按应用' }));
    await user.click(within(ring).getByRole('button', { name: /^邮件 › 摘要，/ }));
    const window_ = await screen.findByRole('dialog', { name: '邮件 › 摘要' });
    const workers = within(window_).getByRole('group', { name: '邮件 › 摘要，今天每个 Worker 的请求' });
    expect(
      within(workers)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([expect.stringMatching(/^todofy /) as string, expect.stringMatching(/^todofy-core /) as string]);
    expect(within(window_).getByRole('link', { name: '信号、操作和备份' })).toHaveAttribute('href', '#/apps/todofy');
  });

  it("adds the requests up by group first, in both charts, and opens a group's apps, each leading to its Workers", async () => {
    await showCloudflare({ ...healthy(), usageHistory: { ...usageHistory(), quota: 'workers_requests' } });
    expect(await screen.findByRole('group', { name: '每天的请求，按组' })).toBeInTheDocument();
    const user = userEvent.setup();
    await user.click(within(section('请求是谁用的')).getByRole('button', { name: /^邮件，/ }));
    const group = await screen.findByRole('dialog', { name: '邮件' });
    await user.click(within(group).getByRole('button', { name: /^邮件 › 摘要/ }));
    expect(await screen.findByRole('dialog', { name: '邮件 › 摘要' })).toBeInTheDocument();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
  });

  it('opens a day of requests: how many, against its usual, and who made the most', async () => {
    await showCloudflare({ ...healthy(), usageHistory: { ...usageHistory(), quota: 'workers_requests' } });
    const days = await screen.findByRole('group', { name: '每天的请求，按组' });
    await userEvent.setup().click(within(days).getByRole('button', { name: /^9\/28/ }));
    const window_ = await screen.findByRole('dialog', { name: '9月28日（UTC）' });
    expect(window_).toHaveTextContent('这一天 12,000 次请求，平时这个星期几约 3,100 次，偏高。');
    expect(window_).toHaveTextContent('邮件 › 收件 7,200 次');
    expect(window_).toHaveTextContent('其他 3,600 次');
  });

  it('says when the days cannot be read, and keeps the allowances', async () => {
    const calls = await showCloudflare((call) => {
      if (call.path.startsWith(PATHS.usageHistory)) throw new TypeError('synthetic read failure');
      return healthy();
    });
    expect(await screen.findByText(/^读不到每天的用量：/)).toBeInTheDocument();
    expect(allowance('Workers 请求')).toBeInTheDocument();
    expect(calls.some((call) => call.path.startsWith(PATHS.usageHistory))).toBe(true);
  });
});

describe('a storage reading kept from an earlier answer', () => {
  const measured_at = '2026-09-28T23:40:00.000Z';
  const kept = (): Scenario => withRows({ r2_storage: { measured_at }, do_storage: { measured_at } });

  it('says when it was read, on the first screen and in its window', async () => {
    await showCloudflare(kept());
    expect(allowance('R2 存储')).toHaveTextContent('昨天 07:40');
    expect(allowance('R2 存储')).toHaveAccessibleName(/昨天 07:40 的读数/);
    expect(allowance('D1 存储（全部数据库）')).not.toHaveTextContent('昨天');
    const window_ = await openAllowance('R2 存储');
    expect(window_).toHaveTextContent('已用 837 MB');
    expect(window_).toHaveTextContent('这是昨天 07:40 的读数：今天（UTC）还没有新的。');
  });

  it('says so in the plan and beside the sizes of the resources', async () => {
    await showCloudflare(kept(), { part: '套餐' });
    const row = within(section('套餐和额度')).getByRole('row', { name: /^R2 存储/ });
    expect(row).toHaveTextContent('837 MB（昨天 07:40 的读数）');
    await openPart('资源');
    const resources = section('存储与资源');
    expect(within(resources).getByRole('region', { name: 'R2 存储桶' })).toHaveTextContent('大小是昨天 07:40 的读数');
    expect(within(resources).getByRole('region', { name: 'Durable Objects' })).toHaveTextContent(
      '存储只有账户总量（12.4 MB，昨天 07:40 的读数）',
    );
    expect(within(resources).getByRole('region', { name: 'D1 数据库' })).not.toHaveTextContent('的读数');
  });
});

describe('用量 in 明细', () => {
  it('lists the allowances of the plan by period, with when each starts again and what the guard does', async () => {
    await showCloudflare(healthy(), { part: '套餐' });
    const plan = section('套餐和额度');
    for (const name of ['每日', '每月', '存储']) expect(within(plan).getByRole('region', { name })).toBeInTheDocument();
    expect(within(plan).getByText(/每天 00:00 UTC 重置/)).toHaveTextContent(
      '每天 00:00 UTC 重置，计入自动降载（Workers AI neurons 除外）',
    );
    const row = within(plan).getByRole('row', { name: /^Workers 请求/ });
    expect(
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent?.trim()),
    ).toEqual(['712 次', '100,000 次', '0.7%', '0.8%']);
  });

  it("warns on Workers AI at 80 % but never names it as the guard's highest trigger", async () => {
    await showCloudflare(withRows({ ai_neurons: { used: 9_650.4, projected: null, projected_percent: null } }), {
      part: '套餐',
    });
    expect(within(section('套餐和额度')).getByRole('row', { name: /^Workers AI neurons/ })).toHaveTextContent(
      '超过 95%',
    );
    const guard = section('非关键后台工作');
    expect(guard).toHaveTextContent('未降载');
    expect(guard).not.toHaveTextContent('Workers AI');
    // Rounded down: 349.6 left reads 349, never more than there is.
    expect(await openAllowance('Workers AI neurons')).toHaveTextContent('剩余 349 neurons');
  });

  it('marks a quota row by its measured value, as the guard does: 79.95 % reads 80 % but is below it (C3)', async () => {
    await showCloudflare(withRows({ d1_rows_read: { used: 3_997_500 }, d1_rows_written: { used: 80_000 } }), {
      part: '套餐',
    });
    const plan = section('套餐和额度');
    const read = within(plan).getByRole('row', { name: /^D1 读取行数/ });
    expect(read).toHaveTextContent('80%');
    expect(read).not.toHaveTextContent('超过');
    expect(within(plan).getByRole('row', { name: /^D1 写入行数/ })).toHaveTextContent('超过 80%');
  });

  it('lists the discovered Workers with owner, flows, errors and CPU against 10 ms', async () => {
    await showCloudflare(healthy());
    const table = within(section('Worker · 5 个（自动发现）')).getByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((row) => within(row).getAllByRole('rowheader')[0]?.textContent)).toEqual([
      'todofy',
      'ziyixi-notion-publish',
      'mail-hero',
      'home',
      'todofy-core',
      '合计',
    ]);
    const todofy = rows[0] as HTMLElement;
    expect(within(todofy).getByText('邮件 › 摘要')).toBeInTheDocument();
    expect(
      within(todofy)
        .getAllByText(/^(邮件 → 任务|每日 Newsletter|运维摘要)$/)
        .map((tag) => tag.textContent),
    ).toEqual(['邮件 → 任务', '每日 Newsletter']);
    expect(within(todofy).getByText('2 · 0.9%')).toBeInTheDocument();
    expect(within(todofy).getByRole('img', { name: 'CPU p99 3.6 ms，Free 上限 10 ms' })).toBeInTheDocument();

    const notion = rows[1] as HTMLElement;
    expect(within(notion).getByText('样本太少（< 20 次），不判定', { selector: '.cell-note' })).toBeInTheDocument();
    expect(within(notion).getByRole('img', { name: 'CPU p99 8.4 ms，Free 上限 10 ms，接近上限' })).toBeInTheDocument();
    expect(within(notion).getByText('接近 Free 10 ms')).toBeInTheDocument();

    expect(within(rows[2] as HTMLElement).getByText('612', { selector: 'td' })).toBeInTheDocument();
    expect(within(rows[3] as HTMLElement).getByText('个人控制台')).toBeInTheDocument();
    const total = rows[5] as HTMLElement;
    expect(
      within(total)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['', '712', '3', '', '213', '1,380', '', '']);
  });

  it('re-sorts the Worker table by its headers; errors first is the default (F11)', async () => {
    await showCloudflare(healthy());
    const table = within(section('Worker · 5 个（自动发现）')).getByRole('table');
    const names = () =>
      within(table)
        .getAllByRole('row')
        .slice(1, -1)
        .map((row) => within(row).getAllByRole('rowheader')[0]?.textContent);
    const header = (name: string) => within(table).getByRole('columnheader', { name: new RegExp(`^${name}`) });
    expect(header('错误')).toHaveAttribute('aria-sort', 'descending');
    expect(header('今日请求')).toHaveAttribute('aria-sort', 'none');
    const user = userEvent.setup();
    await user.click(within(header('今日请求')).getByRole('button'));
    expect(header('今日请求')).toHaveAttribute('aria-sort', 'descending');
    expect(header('错误')).toHaveAttribute('aria-sort', 'none');
    expect(names()).toEqual(['mail-hero', 'todofy', 'home', 'todofy-core', 'ziyixi-notion-publish']);
    await user.click(within(header('今日请求')).getByRole('button'));
    expect(header('今日请求')).toHaveAttribute('aria-sort', 'ascending');
    expect(names()[0]).toBe('ziyixi-notion-publish');
    await user.click(within(header('CPU')).getByRole('button'));
    expect(names()[0]).toBe('ziyixi-notion-publish');
  });

  it('keeps a phone card to two lines: the rest of a Worker is behind 更多 (F9)', async () => {
    await showCloudflare(healthy());
    const table = within(section('Worker · 5 个（自动发现）')).getByRole('table');
    const todofy = within(table).getAllByRole('row')[1] as HTMLElement;
    const more = within(todofy).getByText('更多', { selector: 'summary' }).closest('details') as HTMLElement;
    expect(more).not.toHaveAttribute('open');
    expect(within(more).getByText('子请求').nextElementSibling).toHaveTextContent(/^\d/);
    expect(within(more).getByText('流程').nextElementSibling).toHaveTextContent('邮件 → 任务、每日 Newsletter');
  });

  it('shows an empty table honestly with no Workers', async () => {
    await showCloudflare(withWorkers(0));
    const empty = section('Worker · 0 个（自动发现）');
    expect(within(empty).queryByRole('table')).toBeNull();
    expect(
      within(empty).getByText('今天还没有 Worker 的请求数据。新 Worker 第一次有请求就会出现在这里。'),
    ).toBeInTheDocument();
  });

  it('lists 20 Workers, each unregistered one marked 未登记', async () => {
    await showCloudflare(withWorkers(20));
    const table = within(section('Worker · 20 个（自动发现）')).getByRole('table');
    expect(within(table).getAllByRole('row')).toHaveLength(22);
    expect(within(table).getAllByText('未登记')).toHaveLength(20);
  });

  it('says how many remembered Workers the capped table leaves out (C2)', async () => {
    const base = withWorkers(20);
    await showCloudflare({ ...base, cloudflare: { ...base.cloudflare, workers_omitted: 7 } });
    expect(screen.getByText(/另有 7 个近 30 天出现过的 Worker 未列出/)).toHaveTextContent(
      '另有 7 个近 30 天出现过的 Worker 未列出：今天有请求的全部在表中，其余按最近出现时间列出前 20 个。',
    );
  });

  it('promises nothing from an old reading, and says which day it is of', async () => {
    const base = healthy();
    const usage = { ...base.cloudflare.usage, status: 'stale' as const, fetched_at: '2026-09-28T06:46:00.000Z' };
    await showCloudflare({ ...base, cloudflare: { ...base.cloudflare, usage } });
    const facts = document.querySelector('.pc-facts');
    expect(facts).toHaveTextContent('预计 —读取于 9月28日 14:46，数据过期');
  });

  it('explains unavailable analytics without inventing numbers', async () => {
    await showCloudflare(analyticsUnavailable());
    expect(document.querySelector('.pc-facts')).toHaveTextContent('预计 —读取于 还没有读到过');
    expect(screen.getByText(/获取用量失败：HTTP 401：令牌无效或权限不足（连续 5 次）/)).toBeInTheDocument();
    expect(screen.getByText(/没有最新用量时不会自动进入降载。/)).toBeInTheDocument();
    expect(within(section('每项额度用了多少')).queryAllByRole('button')).toHaveLength(0);
    expect(
      within(section('Worker · 0 个（自动发现）')).getByText('用量数据无法获取，暂时没有 Worker 的指标。'),
    ).toBeInTheDocument();
  });

  it('names registered resources and shows the rest as 未登记 with their ID prefix', async () => {
    await showCloudflare(healthy(), { part: '资源' });
    const resources = section('存储与资源');
    const d1 = within(resources).getByRole('region', { name: 'D1 数据库' });
    expect(within(d1).getByText('未登记 · 8f14e45f')).toBeInTheDocument();
    expect(within(d1).getByText('38.9 MB')).toBeInTheDocument();
    const durable = within(resources).getByRole('region', { name: 'Durable Objects' });
    expect(within(durable).getByText('未登记 · 01234567')).toBeInTheDocument();
    expect(within(durable).getByText('存储只有账户总量（12.4 MB），见上方“存储”额度。')).toBeInTheDocument();
    const r2 = within(resources).getByRole('region', { name: 'R2 存储桶' });
    expect(within(r2).getByText('mail-hero 邮件存储')).toBeInTheDocument();
    expect(within(r2).getByText('未归类操作')).toBeInTheDocument();
  });

  it('shows an unregistered R2 bucket by its full name, so shared prefixes stay apart (F10)', async () => {
    const base = healthy();
    const resources = [
      ...base.cloudflare.resources,
      {
        kind: 'r2' as const,
        id: 'mail-hero-backup',
        resource: null,
        entry: null,
        size_bytes: 1_000,
        requests: null,
        class_a: 1,
        class_b: 1,
      },
      {
        kind: 'r2' as const,
        id: 'mail-hero-backup-old',
        resource: null,
        entry: null,
        size_bytes: 1_000,
        requests: null,
        class_a: 1,
        class_b: 1,
      },
    ];
    await showCloudflare({ ...base, cloudflare: { ...base.cloudflare, resources } }, { part: '资源' });
    const r2 = within(section('存储与资源')).getByRole('region', { name: 'R2 存储桶' });
    expect(within(r2).getByText('未登记 · mail-hero-backup')).toBeInTheDocument();
    expect(within(r2).getByText('未登记 · mail-hero-backup-old')).toBeInTheDocument();
  });

  it('names the backup bucket of the self-hosted servers VPS 备份 under 自托管服务器, not 未登记', async () => {
    const base = healthy();
    const resources = [
      ...base.cloudflare.resources,
      {
        kind: 'r2' as const,
        id: 'vultr-backup',
        resource: 'vps-backup',
        entry: 'self-hosted',
        size_bytes: 790_000_000,
        requests: null,
        class_a: 12,
        class_b: 3,
      },
    ];
    await showCloudflare({ ...base, cloudflare: { ...base.cloudflare, resources } }, { part: '资源' });
    const r2 = within(section('存储与资源')).getByRole('region', { name: 'R2 存储桶' });
    const row = within(r2).getByText('VPS 备份').closest('tr') as HTMLElement;
    expect(row).not.toHaveClass('row-muted');
    expect(within(row).getByText('自托管服务器')).toBeInTheDocument();
    expect(within(row).getByText('790 MB')).toBeInTheDocument();
    expect(within(r2).queryByText(/vultr-backup/)).toBeNull();
  });

  it('shows 配置漂移 as ok with when it was checked and what it compares', async () => {
    await showCloudflare(healthy(), { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('无配置差异')).toBeInTheDocument();
    expect(within(drift).getByText(/上次完成检查/)).toBeInTheDocument();
    expect(within(drift).getByText(/每天 02:00 UTC 起检查一次 7 个 Worker/)).toBeInTheDocument();
    expect(within(drift).getByText(/不读取、不显示任何值/)).toBeInTheDocument();
    expect(within(drift).getByRole('list', { name: '各类差异' })).toHaveTextContent('个人值未设为密钥 0');
  });

  it('lists each drift finding by category, Worker and name', async () => {
    await showCloudflare(configDrift(), { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('与代码不一致：4 处')).toBeInTheDocument();
    const table = within(drift).getByRole('table', { name: '配置差异' });
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) => row.textContent),
    ).toEqual([
      'Worker—synthetic-orphan线上有，代码中没有',
      '自定义域名homestray.example.com线上有，代码中没有',
      '绑定与密钥watchSYNTHETIC_KEY代码中有（secret_text），线上没有',
      '个人值未设为密钥mail-heroSYNTHETIC_PERSONAL应为密钥（secret_text），线上为 plain_text',
    ]);
  });

  it.each(['ok', 'drift'] as const)(
    'keeps account-only history out of configuration warnings when the stored state is %s',
    async (status) => {
      const changed = healthy();
      changed.cloudflare = {
        ...changed.cloudflare,
        drift: driftView({
          status,
          counts: { ...driftView().counts, account_changes: 2 },
          findings: [
            { category: 'account_changes', script: 'api', name: 'user', kind: 'extra', actual: 'update 1' },
            {
              category: 'account_changes',
              script: 'dash',
              name: 'tokens',
              kind: 'extra',
              actual: 'create 1, delete 1',
            },
          ],
        }),
      };
      await showCloudflare(changed, { part: '配置核对' });
      const drift = section('配置漂移');
      expect(within(drift).getByText('无配置差异').closest('.level')).toHaveClass('level-ok');
      expect(within(drift).queryByText(/与代码不一致/)).toBeNull();
      expect(within(drift).queryByRole('table', { name: '配置差异' })).toBeNull();
      const categories = within(drift).getByRole('list', { name: '各类差异' });
      expect(within(categories).getAllByRole('listitem')).toHaveLength(7);
      expect(categories).not.toHaveTextContent(/账户操作|非 CI 改动/);
      const history = within(drift).getByRole('region', { name: '最近账户操作' });
      expect(history).toHaveTextContent('已完成检查读取的历史账户操作，不表示当前配置差异。');
      expect(within(history).getByText(/读取于/)).toBeInTheDocument();
      const table = within(history).getByRole('table', { name: '账户操作历史' });
      expect(
        within(table)
          .getAllByRole('row')
          .slice(1)
          .map((row) => row.textContent),
      ).toEqual(['user经API：修改 1 次', 'tokens经控制台：新建 1 次、删除 1 次']);
      expect(history.querySelector('.level-warn, .level-danger')).toBeNull();
      expect(within(drift).queryByText(/读不了账号审计日志/)).toBeNull();
    },
  );

  it('counts only configuration differences when account history is also present', async () => {
    const changed = configDrift();
    changed.cloudflare = {
      ...changed.cloudflare,
      drift: {
        ...changed.cloudflare.drift,
        counts: { ...changed.cloudflare.drift.counts, account_changes: 1 },
        findings: [
          ...changed.cloudflare.drift.findings,
          { category: 'account_changes', script: 'dash', name: 'tokens', kind: 'extra', actual: 'delete 1' },
        ],
      },
    };
    await showCloudflare(changed, { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('与代码不一致：4 处')).toBeInTheDocument();
    expect(within(drift).getByRole('table', { name: '配置差异' })).not.toHaveTextContent('tokens');
    expect(within(drift).getByRole('table', { name: '账户操作历史' })).toHaveTextContent('tokens经控制台：删除 1 次');
  });

  it('shows an empty historical window separately from a clean configuration result', async () => {
    await showCloudflare(healthy(), { part: '配置核对' });
    expect(within(section('配置漂移')).getByText('无配置差异')).toBeInTheDocument();
    const history = section('最近账户操作');
    expect(history).toHaveTextContent('此历史窗口内没有账户操作记录。');
    expect(within(history).queryByRole('table')).toBeNull();
  });

  it('keeps old account history informational when a later check fails', async () => {
    const failing = healthy();
    failing.cloudflare = {
      ...failing.cloudflare,
      drift: driftView({
        status: 'drift',
        counts: { ...driftView().counts, account_changes: 1 },
        findings: [{ category: 'account_changes', script: 'dash', name: 'tokens', kind: 'extra', actual: 'create 1' }],
        last_error: 'http_403',
        last_error_at: '2026-09-29T03:30:00.000Z',
        consecutive_failed_days: 2,
      }),
    };
    await showCloudflare(failing, { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('无配置差异')).toBeInTheDocument();
    expect(within(drift).getByText(/检查失败：HTTP 403：令牌无效或权限不足（连续 2 天）/)).toHaveTextContent(
      '下方为上次完成的检查结果。',
    );
    expect(within(drift).getByRole('table', { name: '账户操作历史' })).toHaveTextContent('tokens经控制台：新建 1 次');
  });

  it('says when the token could not read the audit log', async () => {
    const unchecked = healthy();
    unchecked.cloudflare = { ...unchecked.cloudflare, drift: driftView({ audit_unchecked: true }) };
    await showCloudflare(unchecked, { part: '配置核对' });
    expect(
      within(section('配置漂移')).getByText(/读不了账号审计日志（需要 Account Settings Read）/),
    ).toBeInTheDocument();
    expect(within(section('最近账户操作')).queryByText('此历史窗口内没有账户操作记录。')).toBeNull();
  });

  it('says 正在重新比对 instead of a mismatch while the result is from before a release', async () => {
    const released = configDrift();
    released.cloudflare = {
      ...released.cloudflare,
      drift: { ...released.cloudflare.drift, outdated: true, in_progress: true },
    };
    await showCloudflare(released, { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('正在重新比对').closest('.level')).toHaveClass('level-neutral');
    expect(within(drift).getByText(/首页换了版本，下方是换版本之前的结果/)).toBeInTheDocument();
    expect(within(drift).queryByText(/与代码不一致/)).toBeNull();
    // What it found before stays readable.
    expect(within(drift).getByRole('table', { name: '配置差异' })).toHaveTextContent('synthetic-orphan');
  });

  it('counts the differences from before a release again when comparing after it fails', async () => {
    const failing = configDrift();
    failing.cloudflare = {
      ...failing.cloudflare,
      drift: { ...failing.cloudflare.drift, outdated: true, last_error: 'http_500', last_error_step: 'account' },
    };
    await showCloudflare(failing, { part: '配置核对' });
    expect(within(section('配置漂移')).getByText('与代码不一致：4 处')).toBeInTheDocument();
  });

  it('says when the drift check fails, keeps the last result, and when no token is configured', async () => {
    const failing = healthy();
    failing.cloudflare = {
      ...failing.cloudflare,
      drift: driftView({
        last_error: 'http_403',
        last_error_step: 'script',
        last_error_at: '2026-09-29T03:30:00.000Z',
        consecutive_failed_days: 2,
      }),
    };
    await showCloudflare(failing, { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText(/检查失败：HTTP 403：令牌无效或权限不足（连续 2 天）/)).toBeInTheDocument();
    expect(within(drift).getByText(/下方为上次完成的检查结果/)).toBeInTheDocument();
  });

  it('says 未配置令牌 for the drift check without the token', async () => {
    const none = healthy();
    none.cloudflare = { ...none.cloudflare, drift: driftView({ status: 'not_configured', checked_at: null }) };
    await showCloudflare(none, { part: '配置核对' });
    const drift = section('配置漂移');
    expect(within(drift).getByText('未配置令牌')).toBeInTheDocument();
    expect(within(drift).queryByRole('list', { name: '各类差异' })).toBeNull();
    expect(within(drift).queryByText('无配置差异')).toBeNull();
    expect(within(section('最近账户操作')).getByText('完成检查后显示账户操作历史。')).toBeInTheDocument();
  });

  it('shows the guard read-only, each service linked to its page, where it is adjusted', async () => {
    await showCloudflare(guardShed(), { part: '套餐' });
    const guard = section('非关键后台工作');
    expect(guard).toHaveTextContent('降载中');
    expect(guard).toHaveTextContent('配额：D1 读取行数');
    expect(guard).toHaveTextContent('80% 自动降载 / 70% 解除');
    expect(guard).toHaveTextContent('邮件 › 收件 已生效');
    expect(guard).toHaveTextContent('邮件 › 摘要 已生效（上次下发失败）');
    expect(within(guard).getByRole('link', { name: '邮件 › 摘要' })).toHaveAttribute('href', '#/apps/todofy');
    expect(guard).toHaveTextContent('在各应用页调整');
    expect(within(guard).queryByRole('button')).toBeNull();
  });

  it('refreshes the usage through RefreshCloudflareView and says when it was too soon', async () => {
    let refreshed = true;
    const base = healthy();
    const calls = await showCloudflare((call) => ({
      ...base,
      cloudflare: {
        ...base.cloudflare,
        usage: { ...base.cloudflare.usage, rows: quotaRows({ workers_requests: { used: 800 } }) },
        // A declined refresh answers with the Worker's next window (60 s here).
        refresh: {
          ...base.cloudflare.refresh,
          refreshed,
          next_refresh_at:
            !refreshed && call.path.endsWith(':refresh')
              ? new Date(NOW.getTime() + 60_000).toISOString()
              : NOW.toISOString(),
        },
      },
    }));
    const user = userEvent.setup();
    const button = screen.getByRole('button', { name: '刷新用量与配置' });
    expect(button).toHaveAccessibleDescription('至少间隔 60 秒');
    await user.click(button);
    await waitFor(() => expect(screen.getByText('用量已刷新，配置核验状态见明细。')).toHaveAttribute('role', 'status'));
    expect(calls.map((call) => call.path)).toContain(PATHS.refreshCloudflare);
    expect(allowance('Workers 请求')).toHaveTextContent('800 / 10万 次');

    refreshed = false;
    await user.click(screen.getByRole('button', { name: '刷新用量与配置' }));
    await waitFor(() => expect(screen.getByText('刚刚刷新过，请在 1 分钟后再试。')).toBeInTheDocument());
  });

  it('does not call a usage refresh a completed configuration check while its bounded check is in progress', async () => {
    const base = configDrift();
    const calls = await showCloudflare(
      (call) => ({
        ...base,
        cloudflare: {
          ...base.cloudflare,
          drift: { ...base.cloudflare.drift, in_progress: call.path === PATHS.refreshCloudflare },
          refresh: { ...base.cloudflare.refresh, refreshed: call.path === PATHS.refreshCloudflare },
        },
      }),
      { part: '配置核对' },
    );
    const drift = section('配置漂移');
    const checkedAt = base.cloudflare.drift.checked_at as string;
    expect(drift.querySelector(`time[datetime="${checkedAt}"]`)).not.toBeNull();
    expect(within(drift).getByText(/「刷新用量与配置」会马上开始一次核验，约一分钟后有结果。/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '刷新用量与配置' }));
    await waitFor(() => expect(screen.getByText('用量已刷新，配置核验进行中。')).toHaveAttribute('role', 'status'));
    expect(within(drift).getByText(/配置核验进行中，下方为上次完成的结果/)).toBeInTheDocument();
    expect(within(drift).getByText('与代码不一致：4 处')).toBeInTheDocument();
    expect(drift.querySelector(`time[datetime="${checkedAt}"]`)).not.toBeNull();
    expect(calls.filter((call) => call.path === PATHS.refreshCloudflare)).toHaveLength(1);
  });

  it('keeps the refresh button disabled until the Worker allows the next one', async () => {
    const base = healthy();
    await showCloudflare({
      ...base,
      cloudflare: {
        ...base.cloudflare,
        refresh: { ...base.cloudflare.refresh, next_refresh_at: new Date(NOW.getTime() + 30_000).toISOString() },
      },
    });
    const button = screen.getByRole('button', { name: '刷新用量与配置' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription('1 分钟后可再次刷新');
  });

  it('highlights the Worker named in the route', async () => {
    await showCloudflare(healthy(), { hash: '#/usage/worker/todofy-core' });
    const row = document.getElementById('worker-todofy-core') as HTMLElement;
    expect(row).toHaveAttribute('aria-current', 'true');
  });

  it('says when the Worker named in the route has no data', async () => {
    await showCloudflare(healthy(), { hash: '#/usage/worker/old-worker' });
    expect(screen.getByText(/没有 Worker/)).toHaveTextContent(
      '没有 Worker old-worker 的数据：它最近 30 天没有请求，或还没有被发现。',
    );
  });

  it('previews Workers Paid monthly allowances and switches the active plan with the passkey', async () => {
    installAuthenticator();
    const base = healthy();
    const calls = await showCloudflare(
      (call) => {
        if (call.path === '/api/v1/cloudflareView:switchQuotaPlan') {
          const paidRows = (base.cloudflare.usage.alternate_rows ?? base.cloudflare.usage.rows).map((r) =>
            r.id === 'do_duration'
              ? { ...r, used: 200_000, percent: 50, projected: 420_000, projected_percent: 105 }
              : r,
          );
          return {
            ...base,
            cloudflare: {
              ...base.cloudflare,
              usage: {
                ...base.cloudflare.usage,
                plan: 'paid',
                rows: paidRows,
                alternate_rows: base.cloudflare.usage.rows,
              },
            },
          };
        }
        return base;
      },
      { other: (call) => passkeyAnswer(call) ?? apiError(404, 'not_found'), part: '套餐' },
    );
    const quota = section('套餐和额度');
    const user = userEvent.setup();
    await user.click(within(quota).getByRole('button', { name: 'Paid · 月度含额' }));
    expect(within(quota).getByText('按订阅账期累计，跨自然月不清零；只提醒，不触发降载')).toBeInTheDocument();
    expect(within(quota).getByText(/按订阅账期累计（9月24日 – 10月23日（UTC），跨自然月不清零）/)).toBeInTheDocument();
    expect(within(quota).getByRole('row', { name: /^Workers 请求 712 次 10,000,000 次 0%/ })).toBeInTheDocument();
    expect(
      within(quota).getByRole('row', { name: /^Workers CPU 时间 12,000 ms 30,000,000 ms 0%/ }),
    ).toBeInTheDocument();
    const activate = within(quota).getByRole('button', { name: '设为生效套餐' });
    await user.click(activate);
    await waitFor(() => expect(screen.getByText(/已将生效套餐切换为 Workers Paid/)).toBeInTheDocument());
    const switched = calls.filter((call) => call.path === '/api/v1/cloudflareView:switchQuotaPlan');
    expect(switched).toHaveLength(1);
    expect(JSON.parse(switched[0]?.body ?? '{}')).toMatchObject({ proof: SECRET });
    const assertion = calls.find((call) => call.path.endsWith(':startPasskeyAssertion'));
    expect(JSON.parse(assertion?.body ?? '{}')).toEqual({ purpose: { kind: 'quota_plan', value: 'paid' } });
    expect(screen.queryByText('接近 Free 10 ms')).toBeNull();
    expect(document.querySelector('.pc-facts')).toHaveTextContent('预计 Durable Objects 时长会超');
    const duration = await openAllowance('Durable Objects 时长');
    expect(duration).toHaveTextContent('Workers / Durable Objects 会被消费上限全部拦截到账期结束');
    await user.click(within(duration).getByRole('button', { name: '关闭' }));
    expect(await openAllowance('Durable Objects 请求')).toHaveTextContent(
      '已按命名空间归属剔除跨 Worker 的 Service Binding 调用',
    );
  });

  it('renders non-ok invocation status counts for Workers and Durable Objects', async () => {
    const base = healthy();
    await showCloudflare({
      ...base,
      cloudflare: {
        ...base.cloudflare,
        workers: [
          {
            script: 'model-router',
            entry: 'model-router',
            requests: 500,
            errors: 5,
            error_percent: 1,
            level: 'ok',
            subrequests: 12,
            cpu_p50_us: 900,
            cpu_p99_us: 4000,
            do_requests: 120,
            do_errors: 3,
            first_seen_day: '2026-09-01',
            last_seen_day: '2026-09-29',
            last_active_hour: null,
            exceeded_resources: 2,
            client_disconnected: 1,
            script_exception: 2,
            do_exceeded_resources: 1,
            do_script_exception: 2,
          },
        ],
      },
    });
    const row = document.getElementById('worker-model-router') as HTMLElement;
    expect(within(row).getAllByText('超资源 2 · 断开 1 · 异常 2').length).toBeGreaterThanOrEqual(1);
    expect(within(row).getByText('超资源 1 · 异常 2')).toBeInTheDocument();
  });
});
