import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { itemSummary, opsInbox, opsSwitch, planOption } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  json,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  type Call,
} from '../test/harness';

/** 首页's inbox: what needs the owner, the agent's work, the changes in effect and the switches. */
describe('首页 inbox', () => {
  it('lists what needs the owner as cards, the incidents first, each with one primary action', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [
          itemSummary(),
          itemSummary({
            name: 'opsItems/M-18',
            app: 'cloudflare',
            severity: 'critical',
            security: true,
            recommendation: planOption({ type: 'owner_only', op: '', params: {}, approvable: false }),
          }),
        ],
        incidents: [
          {
            name: 'opsIncidents/out_of_window',
            first_at: '2026-09-29T13:00:00.000Z',
            last_at: '2026-09-29T13:10:00.000Z',
            count: 2,
            item: 'opsItems/M-20',
          },
        ],
      }),
    });
    renderApp();
    const needs = await screen.findByRole('region', { name: '需要你处理' });
    const cards = within(needs).getAllByRole('article');
    expect(cards.map((card) => card.getAttribute('aria-labelledby'))).toEqual([
      'incident-out_of_window',
      'card-M-17',
      'card-M-18',
    ]);
    expect(cards[0]).toHaveTextContent('2 次，最近');
    expect(within(cards[0] as HTMLElement).getByRole('button', { name: '清除' })).toBeInTheDocument();
    expect(cards[1]).toHaveTextContent('合成：投递积压超过一小时，影响任务及时创建。');
    expect(cards[1]).toHaveTextContent('建议（运行时操作）：延后后台任务（3 小时）');
    expect(within(cards[1] as HTMLElement).getByRole('button', { name: '批准建议' })).toBeInTheDocument();
    expect(within(cards[1] as HTMLElement).getByRole('link', { name: '详情 →' })).toHaveAttribute(
      'href',
      '#/items/M-17',
    );
    expect(cards[2]).toHaveTextContent('安全类事项：只能在 Home 上决定');
    expect(within(cards[2] as HTMLElement).getByRole('button', { name: '我已处理' })).toBeInTheDocument();
    // Each card names its source where it is shown: an app's page, or 用量 for the account's own.
    expect(within(cards[1] as HTMLElement).getByRole('link', { name: '邮件 › 收件' })).toHaveAttribute(
      'href',
      '#/apps/mail-hero',
    );
    expect(within(cards[2] as HTMLElement).getByRole('link', { name: 'Cloudflare' })).toHaveAttribute(
      'href',
      '#/usage',
    );
    // The 事项 tab counts them.
    expect(screen.getByRole('link', { name: '事项，3 项需关注' })).toHaveAttribute('href', '#/items');
  });

  it('lists the items whose condition recovered after the others, quietly: no severity, no approval, and what Home does with them', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        needs_owner: [
          itemSummary(),
          // An owner's question is never active (it has no condition of its own) and still waits for the owner.
          itemSummary({
            name: 'opsItems/M-21',
            code: 'owner_question',
            severity: 'info',
            active: false,
            conclusion: '合成：回答你的问题。',
          }),
          // Home closes a recovered security item by itself too: it waits for that close like any other.
          itemSummary({
            name: 'opsItems/M-20',
            app: 'cloudflare',
            severity: 'critical',
            security: true,
            active: false,
            recommendation: planOption({ type: 'owner_only', op: '', params: {}, approvable: false }),
          }),
          itemSummary({ name: 'opsItems/M-19', severity: 'critical', active: false }),
        ],
      }),
    });
    renderApp();
    const needs = await screen.findByRole('region', { name: '需要你处理' });
    const recovered = within(needs).getByRole('region', { name: '条件已恢复' });
    const live = within(needs)
      .getAllByRole('article')
      .filter((card) => !recovered.contains(card));
    expect(live.map((card) => card.getAttribute('aria-labelledby'))).toEqual(['card-M-17', 'card-M-21']);
    const [, question] = live as [HTMLElement, HTMLElement];
    expect(question).not.toHaveTextContent('条件已恢复');
    const cards = within(recovered).getAllByRole('article');
    expect(cards.map((card) => card.getAttribute('aria-labelledby'))).toEqual(['card-M-20', 'card-M-19']);
    for (const plain of cards) {
      expect(plain).toHaveTextContent('Home 会自动关闭。');
      expect(plain).not.toHaveTextContent('严重');
      expect(plain).not.toHaveClass('card-tone-critical');
      // The decisions stay on its page, none on the card.
      expect(within(plain).queryByRole('button')).toBeNull();
    }
    expect(within(cards[1] as HTMLElement).getByRole('link', { name: '详情 →' })).toHaveAttribute(
      'href',
      '#/items/M-19',
    );
    expect(screen.getByRole('link', { name: '事项，2 项需关注' })).toHaveAttribute('href', '#/items');
  });

  it('keeps a recovered item among those waiting while Home has no policy it can use: nothing closes it then', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        policy: 'missing',
        needs_owner: [
          itemSummary({
            name: 'opsItems/M-20',
            app: 'cloudflare',
            severity: 'critical',
            security: true,
            active: false,
            recommendation: planOption({ type: 'owner_only', op: '', params: {}, approvable: false }),
          }),
        ],
      }),
    });
    renderApp();
    const needs = await screen.findByRole('region', { name: '需要你处理' });
    expect(within(needs).queryByRole('region', { name: '条件已恢复' })).toBeNull();
    const card = within(needs).getByRole('article');
    expect(card).toHaveClass('card-tone-critical');
    expect(card).toHaveTextContent('条件已恢复；Home 读不到运维策略，暂不自动关闭。');
    expect(card).toHaveTextContent('安全类事项：只能在 Home 上决定，助理也能看到全部详情。');
    expect(within(card).getByRole('button', { name: '我已处理' })).toBeInTheDocument();
  });

  it("says so when nothing needs the owner, and shows the assistant's last read and the last round", async () => {
    freezeClock();
    serve(healthy());
    renderApp();
    expect(await screen.findByText('没有需要你处理的事。')).toBeInTheDocument();
    const status = screen.getByLabelText('运维状态');
    expect(status).toHaveTextContent('助理上次读取：3小时前');
    expect(status).toHaveTextContent('上一轮运维：正常结束');
    expect(screen.queryByRole('region', { name: '生效中的改动' })).toBeNull();
  });

  it('shows the changes in effect only while there are any, undoes one Home can undo with the passkey, and links a usage window to 用量', async () => {
    freezeClock();
    installAuthenticator();
    const undone: Call[] = [];
    serve(
      {
        ...healthy(),
        inbox: opsInbox({
          changes: [
            {
              name: 'opsChanges/op-synthetic-1',
              app: 'mail-hero',
              op: 'shed',
              until: '2026-09-29T20:00:00.000Z',
              undo: 'expires',
              undoable: true,
              op_title: '延后后台任务',
            },
            {
              name: 'opsChanges/op-synthetic-2',
              app: 'watch',
              op: 'pause_checks',
              until: null,
              undo: 'manual',
              undoable: false,
              op_title: null,
            },
            {
              name: 'opsChanges/op-synthetic-3',
              app: 'dashboard',
              op: 'usage_window',
              until: '2026-09-30T20:00:00.000Z',
              undo: 'expires',
              undoable: false,
              op_title: '登记用量窗口',
            },
          ],
        }),
      },
      (call) => {
        const answered = passkeyAnswer(call);
        if (answered !== null) return answered;
        undone.push(call);
        return json({ run_id: 'op-synthetic-undo' });
      },
    );
    const user = userEvent.setup();
    renderApp();
    const changes = await screen.findByRole('region', { name: '生效中的改动' });
    const rows = within(changes).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('邮件 › 收件 · 延后后台任务 · 到');
    expect(rows[1]).toHaveTextContent('pause_checks · 直到你恢复');
    expect(within(rows[1] as HTMLElement).queryByRole('button')).toBeNull();
    // A window of expected usage ends on 用量: the line links there instead of an undo.
    expect(rows[2]).toHaveTextContent('登记用量窗口 · 到');
    expect(within(rows[2] as HTMLElement).queryByRole('button')).toBeNull();
    expect(within(rows[2] as HTMLElement).getByRole('link', { name: '在「用量」里结束' })).toHaveAttribute(
      'href',
      '#/usage',
    );
    // Undoing ends the shed early: the dialog says so, and the passkey proves exactly this change.
    await user.click(within(rows[0] as HTMLElement).getByRole('button', { name: '撤销' }));
    const dialog = screen.getByRole('dialog', { name: '撤销：延后后台任务' });
    expect(dialog).toHaveTextContent('降载解除');
    await user.click(within(dialog).getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(undone.map((call) => call.path)).toEqual(['/api/v1/opsChanges/op-synthetic-1:undo']));
    expect(JSON.parse(undone[0]?.body ?? '{}')).toMatchObject({
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
      proof: SECRET,
    });
  });

  it("lists what the owner's passkeys did lately, only while there is any, and links to the passkeys", async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        passkey_activity: [
          {
            at: '2026-09-29T13:50:00.000Z',
            event: 'proof',
            label: 'phone',
            purpose: 'approve',
            item: 'opsItems/M-17',
            target: 'plan-synthetic-1',
          },
          {
            at: '2026-09-29T13:00:00.000Z',
            event: 'registered',
            label: 'security_key',
            purpose: null,
            item: null,
            target: null,
          },
          {
            at: '2026-09-28T09:00:00.000Z',
            event: 'removed',
            label: 'laptop',
            purpose: null,
            item: null,
            target: null,
          },
        ],
      }),
    });
    const view = renderApp();
    const line = await screen.findByRole('region', { name: '通行密钥' });
    const rows = within(line).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('「手机」验证：批准方案（M-17 · plan-synthetic-1）');
    expect(rows[1]).toHaveTextContent('登记了「安全密钥」');
    expect(rows[2]).toHaveTextContent('移除了「笔记本」');
    expect(within(line).getByRole('link', { name: '管理通行密钥 →' })).toHaveAttribute('href', '#/apps/home');
    view.unmount();
    serve({ ...healthy(), inbox: opsInbox() });
    renderApp();
    await screen.findByRole('group', { name: 'Agent 模式' });
    expect(screen.queryByRole('region', { name: '通行密钥' })).toBeNull();
  });

  it('lists a switch the assistant or Home lowered as a change in effect until the owner raises it, with no undo', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        switches: [
          opsSwitch('agent_mode', {
            value: 'read_only',
            stored: 'read_only',
            changed_at: '2026-09-29T13:10:00.000Z',
            changed_via: 'system',
            reason: 'out_of_window',
          }),
          opsSwitch('mcp_command', {
            value: 'off',
            stored: 'off',
            changed_at: '2026-09-29T12:00:00.000Z',
            changed_via: 'ops_owner',
            reason: 'command',
          }),
        ],
      }),
    });
    renderApp();
    const changes = await screen.findByRole('region', { name: '生效中的改动' });
    expect(
      within(changes)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([
      'Agent 模式：只读 · 窗外调用后自动降低 · 直到你在「开关」里调高',
      'MCP 指挥：关闭 · 经助理的指令 · 直到你在「开关」里调高',
    ]);
    // Raising takes a passkey in 开关: nothing to undo here.
    expect(within(changes).queryByRole('button')).toBeNull();
  });

  it("lists the agent's latest work, newest first, with links to the items", async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        activity: [
          {
            at: '2026-09-29T13:40:00.000Z',
            via: 'ops',
            item: 'opsItems/M-17',
            app: 'mail-hero',
            code: 'pending_stale',
            op: 'escalate',
            result: 'ok',
            verify: null,
            op_title: null,
          },
          {
            at: '2026-09-29T13:35:00.000Z',
            via: 'ops',
            item: 'opsItems/M-16',
            app: 'watch',
            code: 'backup_stale',
            op: 'backup_now',
            result: 'ok',
            verify: null,
            op_title: '立即备份',
          },
        ],
      }),
    });
    renderApp();
    const timeline = await screen.findByRole('region', { name: 'Agent 最近处理的' });
    expect(
      within(timeline)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([
      // Yesterday's rows say so (the browser's day is 9月30日 in these tests).
      '昨天 21:40M-17 · 邮件 › 收件 · 转给你，附修复方案',
      '昨天 21:35M-16 · 网页监视 · 立即备份',
    ]);
    expect(within(timeline).getByRole('link', { name: 'M-16' })).toHaveAttribute('href', '#/items/M-16');
  });

  it('lowers a switch in one click and raises one only with a passkey', async () => {
    const set: Call[] = [];
    installAuthenticator();
    serve({ ...healthy(), inbox: opsInbox() }, (call) => {
      const answered = passkeyAnswer(call);
      if (answered !== null) return answered;
      set.push(call);
      return json({ ops_switch: opsSwitch('agent_mode', { value: 'off', stored: 'off' }) });
    });
    const user = userEvent.setup();
    renderApp();
    const agent = await screen.findByRole('group', { name: 'Agent 模式' });
    expect(within(agent).getByRole('button', { name: '允许 T1' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(agent).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(set).toHaveLength(1));
    expect(set[0]?.path).toBe('/api/v1/opsSwitches/agent_mode:set');
    expect(JSON.parse(set[0]?.body ?? '{}')).toEqual({
      value: 'off',
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
  });

  it('raises a switch with a proof for exactly that value, and not while an incident holds it down', async () => {
    const set: Call[] = [];
    installAuthenticator();
    serve(
      {
        ...healthy(),
        inbox: opsInbox({
          switches: [
            opsSwitch('agent_mode', { value: 'read_only', stored: 'read_only' }),
            opsSwitch('mcp_command', {
              value: 'read_only',
              stored: 'read_only',
              changed_via: 'system',
              reason: 'cap_exhausted',
              blocked_by: ['owner_cap'],
            }),
          ],
        }),
      },
      (call) => {
        const answered = passkeyAnswer(call);
        if (answered !== null) return answered;
        set.push(call);
        return json({ ops_switch: opsSwitch('agent_mode') });
      },
    );
    const user = userEvent.setup();
    renderApp();
    const command = await screen.findByRole('group', { name: 'MCP 指挥' });
    expect(within(command).getByRole('button', { name: '允许' })).toBeDisabled();
    expect(command).toHaveTextContent('/ops-owner 用完了上限：清除后才能调高。');
    expect(command).toHaveTextContent('用完上限后自动降低');
    const agent = screen.getByRole('group', { name: 'Agent 模式' });
    await user.click(within(agent).getByRole('button', { name: '允许 T1' }));
    await user.click(
      within(screen.getByRole('dialog', { name: '把Agent 模式调高为「允许 T1」' })).getByRole('button', {
        name: '用通行密钥确认',
      }),
    );
    await waitFor(() => expect(set).toHaveLength(1));
    expect(JSON.parse(set[0]?.body ?? '{}')).toMatchObject({ value: 'allow_t1', proof: SECRET });
  });

  it('reads the inbox once on every tab, so a page loaded on 应用、用量、备份 or 流程 has the 事项 badge too', async () => {
    freezeClock();
    const inbox = opsInbox({
      needs_owner: [itemSummary(), itemSummary({ name: 'opsItems/M-18' })],
      incidents: [
        {
          name: 'opsIncidents/out_of_window',
          first_at: '2026-09-29T13:00:00.000Z',
          last_at: '2026-09-29T13:10:00.000Z',
          count: 2,
          item: 'opsItems/M-20',
        },
      ],
    });
    for (const hash of ['#/apps', '#/apps/todofy', '#/usage', '#/backups', '#/flows']) {
      const calls = serve({ ...healthy(), inbox }, () => apiError(404, 'not_found'));
      const { unmount } = renderApp(hash);
      const nav = await screen.findByRole('navigation', { name: '视图' });
      expect(await within(nav).findByRole('link', { name: '事项，3 项需关注' }), hash).toBeInTheDocument();
      expect(
        calls.filter((call) => call.path === '/api/v1/opsInbox'),
        hash,
      ).toHaveLength(1);
      unmount();
    }
  });
});
