import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { itemSummary, opsInbox, opsItem } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  instead,
  json,
  onlyOnce,
  passkeyAnswer,
  PATHS,
  pending,
  renderApp,
  SECRET,
  serve,
  type Call,
} from '../test/harness';

/** The rows of the items' list; each is a link whose name is its whole line. */
const rows = async () => within(await screen.findByRole('group', { name: '事项' })).getAllByRole('link');
const rowOf = async (id: string) => {
  const row = (await rows()).find((link) => link.getAttribute('href') === `#/items/${id}`);
  if (row === undefined) throw new Error(`no row for ${id}`);
  return row;
};

/** What the steps of an item's way say, in order. */
const steps = () =>
  within(screen.getByRole('list', { name: '一件事项走到哪' }))
    .getAllByRole('link')
    .map((step) => step.querySelector('span')?.textContent);
const past = () => screen.getByRole('region', { name: '这两周出过什么事' });

/** The first screen: how many stand at each step, and the two weeks, from what was read and from nothing else. */
describe('事项, its counts and its two weeks', () => {
  const UNREAD = ['—', '—', '—', '—', '—', '看最近关掉的'];

  it('says no number and never 没有 before the inbox is read, nor when it cannot be read', async () => {
    freezeClock();
    serve({ ...healthy(), items: [itemSummary()] });
    instead(PATHS.inbox, pending);
    const waiting = renderApp('#/items');
    await rows();
    expect(steps()).toEqual(UNREAD);
    waiting.unmount();
    instead(PATHS.inbox, () => apiError(409, 'aborted', '读取失败'));
    renderApp('#/items');
    expect(await screen.findByText('无法读取事项：读取失败', { exact: false })).toBeInTheDocument();
    expect(steps()).toEqual(UNREAD);
  });

  it('draws no empty weeks while the items are read, nor when they cannot be read', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.items, pending);
    const waiting = renderApp('#/items');
    await screen.findByRole('list', { name: '一件事项走到哪' });
    expect(past().querySelector('svg')).toBeNull();
    waiting.unmount();
    instead(PATHS.items, () => apiError(409, 'aborted', '读取失败'));
    renderApp('#/items');
    expect(await screen.findByText('这次没有读到事项，画不出来。')).toBeInTheDocument();
    expect(past().querySelector('svg')).toBeNull();
  });

  it('counts at 等你决定 only what is left to decide, and names what Home closes by itself', async () => {
    freezeClock();
    const recovered = [18, 19, 20].map((n) => itemSummary({ name: `opsItems/M-${String(n)}`, active: false }));
    serve({ ...healthy(), inbox: opsInbox({ states: { needs_owner: 3 }, needs_owner: recovered }) });
    const page = renderApp('#/items');
    await rows();
    await waitFor(() => expect(steps()[2]).toBe('没有，3 件等着自动关闭'));
    const step = screen.getByRole('link', { name: /等你决定/ });
    expect(step).toHaveAttribute('data-state', 'idle');
    page.unmount();
    serve({
      ...healthy(),
      inbox: opsInbox({ states: { needs_owner: 4 }, needs_owner: [itemSummary(), ...recovered] }),
    });
    renderApp('#/items');
    await rows();
    await waitFor(() => expect(steps()[2]).toBe('1 件，另有 3 件等着自动关闭'));
    expect(screen.getByRole('link', { name: /等你决定/ })).toHaveAttribute('data-state', 'warn');
  });

  it('counts and lists a recovered item as the owner’s while Home has no policy: nothing else closes it', async () => {
    freezeClock();
    const recovered = itemSummary({ name: 'opsItems/M-18', active: false });
    const inbox = opsInbox({ policy: 'missing', states: { needs_owner: 1 }, needs_owner: [recovered] });
    serve({ ...healthy(), inbox, items: [recovered] });
    renderApp('#/items');
    await waitFor(() => expect(steps()[2]).toBe('1 件'));
    expect((await rowOf('M-18')).closest('section')).toHaveTextContent(/^等你决定/);
  });

  it('draws what ended in the two weeks too: the closed and the harmless ones', async () => {
    freezeClock();
    serve(healthy());
    const calls = instead(PATHS.items, (call) => {
      const state = new URLSearchParams(call.path.split('?')[1]).get('state');
      const ended = (name: string, of: 'closed' | 'harmless') =>
        itemSummary({ name: `opsItems/${name}`, state: of, active: false });
      const items =
        state === 'closed' ? [ended('M-3', state)] : state === 'harmless' ? [ended('M-4', state)] : [itemSummary()];
      return json({ ops_items: items, next_page_token: '' });
    });
    renderApp('#/items');
    await rows();
    for (const id of ['M-17', 'M-3', 'M-4'])
      expect((await within(past()).findAllByRole('button', { name: new RegExp(`^${id} `) })).length).toBeGreaterThan(0);
    expect(calls.filter(({ path }) => path.startsWith(PATHS.items))).toHaveLength(3);
  });

  it('reads the ended items on, page after page, until one ended before the days it draws', async () => {
    freezeClock();
    serve(healthy());
    // As the Worker answers them: the one closed last first, the third page a month old.
    const pages: Readonly<Record<string, { ids: number[]; state_at: string; next: string }>> = {
      '': { ids: [9, 8], state_at: '2026-09-29T10:00:00.000Z', next: 'two' },
      two: { ids: [7, 6], state_at: '2026-09-20T10:00:00.000Z', next: 'three' },
      three: { ids: [5], state_at: '2026-08-20T10:00:00.000Z', next: 'four' },
    };
    const calls = instead(PATHS.items, (call) => {
      const query = new URLSearchParams(call.path.split('?')[1]);
      if (query.get('state') !== 'closed') return json({ ops_items: [], next_page_token: '' });
      const page = pages[query.get('page_token') ?? ''];
      if (page === undefined) return apiError(400, 'invalid_input');
      const closed = page.ids.map((id) =>
        itemSummary({
          name: `opsItems/M-${String(id)}`,
          state: 'closed',
          active: false,
          opened_at: page.state_at,
          state_at: page.state_at,
        }),
      );
      return json({ ops_items: closed, next_page_token: page.next });
    });
    renderApp('#/items');
    await screen.findByRole('region', { name: '这两周出过什么事' });
    for (const id of ['M-9', 'M-8', 'M-7', 'M-6'])
      expect((await within(past()).findAllByRole('button', { name: new RegExp(`^${id} `) })).length).toBeGreaterThan(0);
    expect(past()).toHaveTextContent('已搁置的不画');
    expect(within(past()).queryByRole('button', { name: /^M-5 / })).toBeNull();
    expect(calls.filter(({ path }) => path.includes('state=closed'))).toHaveLength(3);
  });

  it('draws nothing of a list it could read only in part', async () => {
    freezeClock();
    serve(healthy());
    instead(PATHS.items, (call) => {
      const query = new URLSearchParams(call.path.split('?')[1]);
      if (query.get('page_token') !== null) return apiError(409, 'aborted', '读取失败');
      const state = query.get('state') === 'closed' ? 'closed' : 'new';
      return json({ ops_items: [itemSummary({ state })], next_page_token: state === 'closed' ? 'two' : '' });
    });
    renderApp('#/items');
    expect(await screen.findByText('这次没有读到事项，画不出来。')).toBeInTheDocument();
    expect(past().querySelector('svg')).toBeNull();
  });

  it('says that the inbox could not be read again, and keeps what it has', async () => {
    freezeClock();
    const user = userEvent.setup();
    const base = healthy();
    serve({
      ...base,
      home: { ...base.home, refresh: { ...base.home.refresh, next_refresh_at: base.home.generated_at } },
    });
    instead(
      PATHS.inbox,
      onlyOnce(() => opsInbox({ states: { new: 2 } })),
    );
    renderApp('#/items');
    await waitFor(() => expect(steps()[0]).toBe('2 件'));
    await user.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/自动更新失败：读取失败/)).toHaveTextContent(/下面显示的是 刚刚 的数据。/);
    expect(steps()[0]).toBe('2 件');
  });
});

/** The 事项 tab: its way, two weeks and list, one item in full, and the owner's decisions with their passkey and refusals. */
describe('事项', () => {
  it('shows how many items stand at each step of their way, and lists them, those that wait for the owner first', async () => {
    freezeClock();
    const calls = serve({
      ...healthy(),
      inbox: opsInbox({ states: { needs_owner: 1, in_progress: 2 }, needs_owner: [itemSummary()] }),
      items: [
        itemSummary({
          name: 'opsItems/M-18',
          state: 'in_progress',
          conclusion: null,
          recommendation: null,
          code: 'backup_stale',
        }),
        itemSummary(),
      ],
    });
    renderApp('#/items');
    expect((await rows()).map((row) => row.getAttribute('href'))).toEqual(['#/items/M-17', '#/items/M-18']);
    const waiting = await rowOf('M-17');
    expect(waiting).toHaveTextContent('合成：投递积压超过一小时，影响任务及时创建。');
    expect(waiting).toHaveTextContent('需要你处理');
    expect(waiting.closest('section')).toHaveTextContent(/^等你决定/);
    expect(await rowOf('M-18')).toHaveTextContent('处理中');
    const way = within(screen.getByRole('list', { name: '一件事项走到哪' }));
    expect(way.getAllByRole('link').map((step) => [step.textContent, step.getAttribute('href')])).toEqual([
      [expect.stringMatching(/新发现.*没有$/), '#/items/state/new'],
      [expect.stringMatching(/Agent 在处理.*2 件$/), '#/items/state/in_progress'],
      [expect.stringMatching(/等你决定.*1 件$/), '#/items/state/needs_owner'],
      [expect.stringMatching(/已批准，待修复.*没有$/), '#/items/state/approved_pending_fix'],
      [expect.stringMatching(/已修复，待验证.*没有$/), '#/items/state/fixed_pending_verify'],
      [expect.stringMatching(/已关闭.*看最近关掉的$/), '#/items/state/closed'],
    ]);
    expect(calls.some((call) => call.path.startsWith('/api/v1/opsItems?'))).toBe(true);
    // Beside the way: only what is not on it, and only while there is any.
    const filters = screen.getByRole('navigation', { name: '按状态筛选' });
    expect(
      within(filters)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['#/items']);
    // The passkeys are on Home's own page now (应用 › 个人控制台).
    expect(screen.queryByRole('region', { name: '通行密钥' })).toBeNull();
  });

  it('draws the two weeks: a lane an app with its items, each leading to its page', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve({ ...healthy(), items: [itemSummary()] });
    renderApp('#/items');
    await rows();
    const past = screen.getByRole('region', { name: '这两周出过什么事' });
    await user.click(within(past).getAllByRole('button', { name: /^M-17 / })[0] as HTMLElement);
    expect(window.location.hash).toBe('#/items/M-17');
  });

  it('marks an open item whose condition recovered, and keeps listing it by its state', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({ states: { needs_owner: 2 } }),
      items: [itemSummary(), itemSummary({ name: 'opsItems/M-19', severity: 'critical', active: false })],
    });
    renderApp('#/items/state/needs_owner');
    const recovered = await rowOf('M-19');
    // The agent's sentence has its full stop: no comma after it.
    expect(recovered).toHaveTextContent('影响任务及时创建。条件已恢复');
    // It only waits for Home to close it: under its day, not among those that wait for the owner.
    expect(recovered.closest('section')).not.toHaveTextContent('等你决定');
    expect(await rowOf('M-17')).not.toHaveTextContent('条件已恢复');
    const way = within(screen.getByRole('list', { name: '一件事项走到哪' }));
    expect(way.getByRole('link', { name: /等你决定/ })).toHaveAttribute('aria-current', 'step');
  });

  it('marks an open 提示 as neither fine nor in trouble, and parts words without a full stop by a comma', async () => {
    freezeClock();
    serve({
      ...healthy(),
      items: [
        itemSummary({
          app: 'dashboard',
          severity: 'info',
          state: 'new',
          conclusion: null,
          code: 'canary_disabled',
          security: true,
        }),
      ],
    });
    renderApp('#/items');
    const row = await rowOf('M-17');
    expect(row).toHaveTextContent('金丝雀已关闭，安全类');
    expect(row.querySelector('.pc-state')).toHaveAttribute('data-state', 'idle');
  });

  it('marks no closed item, whose condition is gone with it', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({ states: { closed: 1 } }),
      items: [itemSummary({ name: 'opsItems/M-19', state: 'closed', active: false })],
    });
    renderApp('#/items/state/closed');
    expect(await rowOf('M-19')).not.toHaveTextContent('条件已恢复');
  });

  it('asks the API for one state', async () => {
    const calls = serve({ ...healthy(), items: [] });
    renderApp('#/items/state/shelved');
    expect(await screen.findByText('没有「已搁置」的事项。')).toBeInTheDocument();
    expect(calls.some((call) => call.path.startsWith('/api/v1/opsItems?') && /state=shelved/.test(call.path))).toBe(
      true,
    );
  });

  it('asks the API for one group’s, in the state chosen beside it', async () => {
    freezeClock();
    const calls = serve({ ...healthy(), inbox: opsInbox({ states: { shelved: 2 } }), items: [itemSummary()] });
    renderApp('#/items/group/mail');
    expect(await rowOf('M-17')).toHaveTextContent('邮件 › 收件');
    const asked = calls.filter((call) => call.path.startsWith('/api/v1/opsItems?')).map((call) => call.path);
    expect(asked.length).toBeGreaterThan(0);
    for (const path of asked) expect(path).toMatch(/domain=mail/);
    const groups = screen.getByRole('navigation', { name: '按组筛选' });
    expect(
      within(groups)
        .getAllByRole('link')
        .map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['全部', '#/items'],
      ['做事', '#/items/group/work'],
      ['邮件', '#/items/group/mail'],
      ['信息', '#/items/group/info'],
      ['钱', '#/items/group/money'],
      ['平台', '#/items/group/platform'],
    ]);
    expect(within(groups).getByRole('link', { name: '邮件' })).toHaveAttribute('aria-current', 'page');
    // The counts are every group's: none beside the states while one group is shown.
    const states = screen.getByRole('navigation', { name: '按状态筛选' });
    expect(within(states).getByRole('link', { name: '已搁置' })).toHaveAttribute(
      'href',
      '#/items/group/mail/state/shelved',
    );
  });

  it('says so when a group has none', async () => {
    serve({ ...healthy(), items: [] });
    renderApp('#/items/group/money');
    expect(await screen.findByText('钱：没有未关闭的事项。')).toBeInTheDocument();
  });

  it("shows an item in full: the agent's words as plain text, the options with their files, signals and history", async () => {
    freezeClock();
    serve({
      ...healthy(),
      item: opsItem({
        plan: { ...opsItem().plan!, root_cause: '<b>不是标记</b>\n第二行' },
        evidence: {
          codes: ['pending_stale'],
          metrics: { waiting_deliveries: 12, synthetic_new_metric: 4 },
          times: {},
          ids: {},
        },
      }),
    });
    renderApp('#/items/M-17');
    const title = await screen.findByRole('heading', { level: 1, name: /^M-17 · 邮件 › 收件/ });
    // One mark, the state; the severity and the condition as words beside it.
    const head = title.parentElement as HTMLElement;
    expect(head.querySelectorAll('.pill')).toHaveLength(1);
    expect(head).toHaveTextContent('需要你处理警告 · 条件仍存在');
    const plan = screen.getByRole('region', { name: '修复方案' });
    // 结论, 根因, 不处理的后果, 建议 and 备选 all read as the same small heading.
    expect([...plan.querySelectorAll('.subhead')].map((node) => node.textContent)).toEqual([
      '结论',
      '根因',
      '不处理的后果',
      '建议 · 运行时操作',
      '备选 · 改代码',
    ]);
    // The approve button is set off from the summary above it.
    expect(within(plan).getByRole('button', { name: '批准建议' }).closest('.row-actions')).not.toBeNull();
    // Text an agent wrote is shown as text and marked once as the agent's.
    expect(within(plan).getByText(/<b>不是标记<\/b>/)).toBeInTheDocument();
    expect(plan.querySelector('b')).toBeNull();
    expect(within(plan).getAllByText('Agent 撰写')).toHaveLength(1);
    expect(within(plan).getByText('mail-hero/worker/src/pipeline.ts')).toBeInTheDocument();
    expect(within(plan).getByRole('button', { name: '批准建议' })).toBeInTheDocument();
    expect(within(plan).getByRole('button', { name: '批准这个备选' })).toBeInTheDocument();
    const evidence = screen.getByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('自动尝试1 次');
    // A metric by its name, never its raw key; a reason the same as the signal is not said twice.
    expect(evidence).toHaveTextContent('等待投递12');
    expect(evidence).not.toHaveTextContent('waiting_deliveries');
    // A metric without a name only under 原始计数, folded.
    const raw = within(evidence)
      .getByText(/^原始计数/)
      .closest('details') as HTMLElement;
    expect(raw).not.toHaveAttribute('open');
    expect(raw).toHaveTextContent('synthetic_new_metric4');
    expect(evidence).not.toHaveTextContent('观察到的原因');
    const history = screen.getByRole('region', { name: '记录' });
    expect(
      within(history)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([expect.stringContaining('Agent · 转给你，附修复方案'), expect.stringContaining('Agent · 开始处理')]);
    const decisions = screen.getByRole('region', { name: '你的决定' });
    expect(
      within(decisions)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(['我已处理', '退回重新诊断', '搁置', '关闭']);
  });

  it('names the jobs that fail now in the title and why each one ended', async () => {
    freezeClock();
    serve({
      ...healthy(),
      item: opsItem({
        app: 'fleet',
        code: 'workload_job_failed',
        state: 'new',
        plan: null,
        evidence: {
          codes: [],
          metrics: { count: 2, job_sample_ingest_error: 1, job_sample_drill: 1, reason_model_unusable: 1 },
          times: { since: '2026-09-29T10:02:11.000Z', joined: '2026-09-29T11:00:00.000Z' },
          ids: {},
        },
      }),
    });
    renderApp('#/items/M-17');
    const title = await screen.findByRole('heading', { level: 1, name: /^M-17/ });
    expect(title).toHaveTextContent('VPS 定时任务或新版本送达失败：sample-drill、sample-ingest');
    const evidence = screen.getByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('失败的任务sample-ingest：出错退出（退出码 1）');
    expect(evidence).toHaveTextContent('失败的任务sample-drill');
    expect(evidence).toHaveTextContent('任务记下的原因对方拒绝了调用（model_unusable）');
    expect(evidence).not.toHaveTextContent('job_sample');
    expect(within(evidence).getByText('新任务失败于').nextElementSibling?.querySelector('time')).toHaveAttribute(
      'datetime',
      '2026-09-29T11:00:00.000Z',
    );
  });

  it('names the callers of the Model Router that reached their monthly cap, with how much of it they used', async () => {
    freezeClock();
    serve({
      ...healthy(),
      item: opsItem({
        app: 'model-router',
        code: 'caller_spend_limit',
        evidence: {
          codes: [],
          metrics: { count: 2, caller_mailsort: 104, caller_private_jobs: 100 },
          times: {},
          ids: {},
        },
      }),
    });
    renderApp('#/items/M-17');
    const evidence = await screen.findByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('到了上限的调用方邮件 › 分拣：用了上限的 104%');
    expect(evidence).toHaveTextContent('到了上限的调用方私有批量任务：用了上限的 100%');
    expect(evidence).not.toHaveTextContent('caller_');
  });

  it("shows Home's own evidence by name: its condition's start as a time, a canary skip's reason as a reason", async () => {
    freezeClock();
    serve({
      ...healthy(),
      item: opsItem({
        app: 'dashboard',
        code: 'canary_skipped',
        evidence: {
          codes: [],
          metrics: { no_endpoint: 1 },
          times: { since: '2026-09-29T10:02:11.000Z', synthetic_at: '2026-09-29T11:00:00.000Z' },
          ids: {},
        },
      }),
    });
    renderApp('#/items/M-17');
    const evidence = await screen.findByRole('region', { name: '证据' });
    const since = within(evidence).getByText('开始于').nextElementSibling as HTMLElement;
    expect(since.querySelector('time')).toHaveAttribute('datetime', '2026-09-29T10:02:11.000Z');
    expect(evidence).toHaveTextContent('观察到的原因没有投递目标');
    expect(evidence).not.toHaveTextContent('no_endpoint');
    expect(within(evidence).queryByText(/^原始计数/)).toBeNull();
    // A time without a name only under the fold, still as a time.
    const rest = within(evidence)
      .getByText(/^其他原始记录（1 项）/)
      .closest('details') as HTMLElement;
    expect(rest).not.toHaveTextContent('since');
    expect(rest.querySelector('time')).toHaveAttribute('datetime', '2026-09-29T11:00:00.000Z');
  });

  it("says every refusal on the item's history as a sentence, the agent's and /ops-owner's too, and an unknown code as it is", async () => {
    freezeClock();
    const base = opsItem().history[0]!;
    serve({
      ...healthy(),
      item: opsItem({
        history: [
          { ...base, via: 'ops', op: 'start', result: 'agent_read_only' },
          { ...base, via: 'ops_owner', op: 'close', result: 'security_home_only' },
          { ...base, via: 'home', op: 'approve', result: 'synthetic_code' },
        ],
      }),
    });
    renderApp('#/items/M-17');
    const rows = within(await screen.findByRole('region', { name: '记录' })).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('Agent · 开始处理');
    expect(rows[0]).toHaveTextContent('被拒绝：Agent 模式是只读的，Agent 不能做这个操作。');
    expect(rows[1]).toHaveTextContent('被拒绝：安全类事项只能在 Home 上处理。');
    expect(rows[2]).toHaveTextContent('被拒绝：操作被拒绝（synthetic_code）');
  });

  it('approves an option with a passkey proof for exactly it, after saying what it does', async () => {
    const decided: Call[] = [];
    installAuthenticator();
    serve({ ...healthy(), item: opsItem() }, (call) => {
      const answered = passkeyAnswer(call);
      if (answered !== null) return answered;
      if (call.path === '/api/v1/opsItems/M-17:decide') {
        decided.push(call);
        return json({ etag: 'i1-after', state: 'in_progress', run_id: 'op-synthetic' });
      }
      return apiError(404, 'not_found');
    });
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    const plan = await screen.findByRole('region', { name: '修复方案' });
    await user.click(within(plan).getByRole('button', { name: '批准建议' }));
    const dialog = screen.getByRole('dialog', { name: '批准 M-17 的建议方案' });
    expect(dialog).toHaveTextContent('邮件 › 收件：运行「延后后台任务（3 小时）」，Agent 下一轮验证。');
    await user.click(within(dialog).getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(JSON.parse(decided[0]?.body ?? '{}')).toMatchObject({
      etag: 'i1-synthetic',
      kind: 'approve',
      plan_id: 'plan-synthetic-1',
      fingerprint: '0123456789abcdef',
      proof: SECRET,
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect(decided[0]?.headers['x-csrf-token']).toBe('1');
    expect(await screen.findByText('已批准。')).toBeInTheDocument();
  });

  it("names the passkey's purpose by the option: a Home-only one is `home_op`", async () => {
    const purposes: unknown[] = [];
    installAuthenticator();
    const item = opsItem();
    serve(
      {
        ...healthy(),
        item: { ...item, plan: { ...item.plan!, options: [{ ...item.plan!.options[0]!, home_only: true }] } },
      },
      (call) => {
        if (call.path === '/api/v1/passkeyStatus:startPasskeyAssertion')
          purposes.push((JSON.parse(call.body ?? '{}') as { purpose: unknown }).purpose);
        const answered = passkeyAnswer(call);
        if (answered !== null) return answered;
        return json({ etag: 'i1-after', state: 'in_progress', run_id: null });
      },
    );
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '批准建议' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('这是只能在 Home 上批准的操作。');
    await user.click(screen.getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() =>
      expect(purposes).toEqual([
        { kind: 'home_op', item: 'M-17', plan_id: 'plan-synthetic-1', fingerprint: '0123456789abcdef' },
      ]),
    );
  });

  it("shows a refusal's closed code as a sentence, and keeps the dialog open", async () => {
    installAuthenticator();
    serve({ ...healthy(), item: opsItem() }, (call) => {
      const answered = passkeyAnswer(call);
      if (answered !== null) return answered;
      return apiError(400, 'ops_refused', '运维护栏拒绝了这个操作', '0123456789abcdef', { code: 'item_changed' });
    });
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '批准建议' }));
    await user.click(screen.getByRole('button', { name: '用通行密钥确认' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent(
      '事项已经变化，请看最新内容后再决定。',
    );
  });

  it('reads an item again that changed meanwhile, so that the next decision is about the newest', async () => {
    const etags: string[] = [];
    let newest = opsItem();
    serve(
      () => ({ ...healthy(), item: newest }),
      (call) => {
        const { etag } = JSON.parse(call.body ?? '{}') as { etag: string };
        etags.push(etag);
        newest = opsItem({ etag: 'i1-newer' });
        return etag === 'i1-newer'
          ? json({ etag: 'i1-after', state: 'fixed_pending_verify', run_id: null })
          : apiError(400, 'ops_refused', '运维护栏拒绝了这个操作', '0123456789abcdef', { code: 'item_changed' });
      },
    );
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '我已处理' }));
    const dialog = screen.getByRole('dialog', { name: 'M-17：我已处理' });
    await user.click(within(dialog).getByRole('button', { name: '确认' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('事项已经变化，请看最新内容后再决定。');
    await waitFor(async () => {
      await user.click(within(dialog).getByRole('button', { name: '确认' }));
      expect(etags.at(-1)).toBe('i1-newer');
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says why nothing was done when the newest no longer offers the decision', async () => {
    let newest = opsItem();
    serve(
      () => ({ ...healthy(), item: newest }),
      () => {
        newest = opsItem({ etag: 'i1-newer', state: 'in_progress', plan: null, decisions: [] });
        return apiError(400, 'ops_refused', '运维护栏拒绝了这个操作', '0123456789abcdef', { code: 'item_changed' });
      },
    );
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '退回重新诊断' }));
    await user.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('region', { name: '你的决定' })).toHaveTextContent('事项已经变化，请看最新内容后再决定。');
  });

  it('keeps what happens next readable after a decision, when nothing is left to decide', async () => {
    let newest = opsItem();
    serve(
      () => ({ ...healthy(), item: newest }),
      () => {
        newest = opsItem({ etag: 'i1-after', state: 'fixed_pending_verify', decisions: [] });
        return json({ etag: 'i1-after', state: 'fixed_pending_verify', run_id: null });
      },
    );
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '我已处理' }));
    await user.click(screen.getByRole('button', { name: '确认' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: '我已处理' })).toBeNull());
    expect(screen.getByRole('region', { name: '你的决定' })).toHaveTextContent('已记下，Agent 下一轮验证。');
  });

  it('asks for the day before the passkey, not after it', async () => {
    const { get } = installAuthenticator();
    serve(
      { ...healthy(), item: opsItem({ security: true, plan: null, decisions: ['shelve'] }) },
      (call) => passkeyAnswer(call) ?? apiError(404, 'not_found'),
    );
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '搁置' }));
    await user.click(screen.getByRole('button', { name: '用通行密钥确认' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('先选一个日期。');
    expect(get).not.toHaveBeenCalled();
  });

  it('says when the browser gave no passkey answer, sending nothing', async () => {
    installAuthenticator('NotAllowedError');
    const calls = serve({ ...healthy(), item: opsItem() }, (call) => passkeyAnswer(call) ?? apiError(404, 'not_found'));
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    await user.click(await screen.findByRole('button', { name: '批准建议' }));
    await user.click(screen.getByRole('button', { name: '用通行密钥确认' }));
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('验证已取消或超时。');
    expect(calls.filter((call) => call.path.endsWith(':decide'))).toEqual([]);
  });

  it('rejects, shelves within the bound and closes with a reason, without a passkey', async () => {
    // 01:00 in the browser's zone (setup.ts), while UTC's day is still the one before.
    freezeClock();
    const decided: unknown[] = [];
    serve({ ...healthy(), item: opsItem() }, (call) => {
      decided.push(JSON.parse(call.body ?? '{}'));
      return json({ etag: 'i1-after', state: 'closed', run_id: null });
    });
    const user = userEvent.setup();
    renderApp('#/items/M-17');
    const decisions = await screen.findByRole('region', { name: '你的决定' });
    await user.click(within(decisions).getByRole('button', { name: '关闭' }));
    const dialog = screen.getByRole('dialog', { name: 'M-17：关闭' });
    await user.click(within(dialog).getByRole('button', { name: '已在别处修好' }));
    await user.click(within(dialog).getByRole('button', { name: '确认' }));
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'close', reason: 'fixed_elsewhere', etag: 'i1-synthetic' });
    expect(decided[0]).not.toHaveProperty('proof');
    await user.click(within(decisions).getByRole('button', { name: '搁置' }));
    const shelve = screen.getByRole('dialog', { name: 'M-17：搁置到某天' });
    // The browser's local days: from tomorrow to the bound's day (2026-10-14 01:00 there), never UTC's.
    await user.click(within(shelve).getByLabelText('搁置到'));
    const days = screen.getByRole('grid', { name: '搁置到' });
    const day = (iso: string) => days.querySelector(`[data-day="${iso}"]`);
    expect(day('2026-09-30')).toHaveAttribute('aria-disabled', 'true');
    expect(day('2026-10-01')).not.toHaveAttribute('aria-disabled');
    await user.click(screen.getByRole('button', { name: '下个月' }));
    expect(day('2026-10-14')).not.toHaveAttribute('aria-disabled');
    expect(day('2026-10-15')).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: 'M-17：搁置到某天' })).toBeInTheDocument();
    expect(shelve).toHaveTextContent('最晚 2026-10-14。');
    await user.click(within(shelve).getByRole('button', { name: '确认' }));
    expect(within(shelve).getByRole('alert')).toHaveTextContent('先选一个日期。');
  });

  it('closes a security item, or a critical one whose condition is present, with a passkey proof for exactly that', async () => {
    installAuthenticator();
    const purposes: unknown[] = [];
    const decided: unknown[] = [];
    const serveItem = (patch: Parameters<typeof opsItem>[0]) =>
      serve({ ...healthy(), item: opsItem({ plan: null, decisions: ['shelve', 'close'], ...patch }) }, (call) => {
        if (call.path.endsWith(':startPasskeyAssertion'))
          purposes.push((JSON.parse(call.body ?? '{}') as { purpose: unknown }).purpose);
        const answered = passkeyAnswer(call);
        if (answered !== null) return answered;
        decided.push(JSON.parse(call.body ?? '{}'));
        return json({ etag: 'i1-after', state: 'closed', run_id: null });
      });
    serveItem({ security: true, active: false });
    const user = userEvent.setup();
    const view = renderApp('#/items/M-17');
    const decisions = await screen.findByRole('region', { name: '你的决定' });
    await user.click(within(decisions).getByRole('button', { name: '关闭' }));
    await user.click(
      within(screen.getByRole('dialog', { name: 'M-17：关闭' })).getByRole('button', { name: '用通行密钥确认' }),
    );
    await waitFor(() => expect(decided).toHaveLength(1));
    expect(decided[0]).toMatchObject({ kind: 'close', reason: 'not_needed', proof: SECRET });
    expect(purposes).toEqual([{ kind: 'decide', item: 'M-17', decision: 'close' }]);
    view.unmount();
    // A critical item whose condition is present: the same; once it recovered, a click.
    serveItem({ severity: 'critical', active: true });
    const critical = renderApp('#/items/M-17');
    const shown = await screen.findByRole('region', { name: '你的决定' });
    await user.click(within(shown).getByRole('button', { name: '关闭' }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '用通行密钥确认' })).toBeInTheDocument();
    critical.unmount();
    serveItem({ severity: 'critical', active: false });
    renderApp('#/items/M-17');
    const recovered = await screen.findByRole('region', { name: '你的决定' });
    await user.click(within(recovered).getByRole('button', { name: '关闭' }));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: '确认' })).toBeInTheDocument();
  });

  it('says a security item is decided only on Home, and offers clearing for an incident', async () => {
    serve({
      ...healthy(),
      item: opsItem({
        security: true,
        app: 'dashboard',
        code: 'ops_out_of_window',
        plan: null,
        incidents: ['out_of_window'],
        decisions: [],
      }),
    });
    renderApp('#/items/M-17');
    expect(await screen.findByText(/安全类事项：只能在 Home 上决定/)).toBeInTheDocument();
    expect(screen.getByText('还没有修复方案：Agent 在处理，或还没轮到它。')).toBeInTheDocument();
    expect(
      within(screen.getByRole('region', { name: '你的决定' })).getByRole('button', { name: '清除事件' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '个人控制台 的应用页 →' })).toHaveAttribute('href', '#/apps/home');
  });

  it("links an item of the account's to 用量, never to a page no app has", async () => {
    serve({
      ...healthy(),
      item: opsItem({ app: 'cloudflare', code: 'workers_requests_anomaly', plan: null, decisions: [] }),
    });
    renderApp('#/items/M-17');
    expect(await screen.findByRole('link', { name: '在「用量」查看 →' })).toHaveAttribute('href', '#/usage');
    expect(screen.getAllByRole('link').filter((link) => link.getAttribute('href') === '#/apps/cloudflare')).toEqual([]);
  });

  it('says when there is no such item', async () => {
    serve(healthy());
    renderApp('#/items/M-99');
    expect(await screen.findByRole('alert')).toHaveTextContent('找不到事项 M-99。');
  });
});
