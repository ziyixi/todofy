import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { itemSummary, opsInbox, opsSwitch } from '../test/ops-fixtures';
import {
  apiError,
  freezeClock,
  installAuthenticator,
  json,
  openPart,
  passkeyAnswer,
  renderApp,
  SECRET,
  serve,
  type Call,
} from '../test/harness';

/** 事项 around its list: the incidents, the agent's health and work, the changes in effect and the switches. */
describe('事项 inbox', () => {
  it('puts the open incidents first, each with its clearing', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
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
    renderApp('#/items');
    const card = await screen.findByRole('article', { name: /窗外/ });
    expect(card).toHaveTextContent('2 次，最近');
    expect(within(card).getByRole('link', { name: 'M-20' })).toHaveAttribute('href', '#/items/M-20');
    expect(within(card).getByRole('button', { name: '清除' })).toBeInTheDocument();
  });

  it("shows the assistant's last read and the last round, and no empty box", async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/items');
    await screen.findByRole('group', { name: 'Agent 模式' });
    const facts = document.querySelector('.pc-facts');
    expect(facts).toHaveTextContent('助理上次读取 3小时前');
    expect(facts).toHaveTextContent('上一轮运维 正常结束');
    expect(facts).toHaveTextContent('Agent 模式 允许 T1');
    expect(screen.queryByRole('article')).toBeNull();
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
    renderApp('#/items');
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
    const view = renderApp('#/items');
    await openPart('通行密钥');
    const line = await screen.findByRole('region', { name: '通行密钥' });
    const rows = within(line).getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent('「手机」验证：批准方案（M-17 · plan-synthetic-1）');
    expect(rows[1]).toHaveTextContent('登记了「安全密钥」');
    expect(rows[2]).toHaveTextContent('移除了「笔记本」');
    expect(within(line).getByRole('link', { name: '管理通行密钥 →' })).toHaveAttribute('href', '#/apps/home');
    view.unmount();
    serve({ ...healthy(), inbox: opsInbox() });
    renderApp('#/items');
    await screen.findByRole('group', { name: 'Agent 模式' });
    expect(screen.queryByRole('button', { name: '通行密钥' })).toBeNull();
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
    renderApp('#/items');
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
    renderApp('#/items');
    await openPart('Agent 最近处理的');
    const records = await screen.findByRole('group', { name: 'Agent 最近处理的' });
    // Under their day (the browser's day is 9月30日 in these tests).
    expect(within(records).getByRole('heading', { level: 3 })).toHaveTextContent(/^9\/29 周二/);
    expect(
      within(records)
        .getAllByRole('link')
        .map((row) => [row.textContent, row.getAttribute('href')]),
    ).toEqual([
      ['21:40M-17转给你，附修复方案，邮件 › 收件', '#/items/M-17'],
      ['21:35M-16立即备份，网页监视', '#/items/M-16'],
    ]);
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
    renderApp('#/items');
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
    renderApp('#/items');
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

  it('reads the inbox once on every tab', async () => {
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
      await waitFor(() =>
        expect(
          calls.filter((call) => call.path === '/api/v1/opsInbox'),
          hash,
        ).toHaveLength(1),
      );
      unmount();
    }
  });
});
