import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { activity, askedItem, itemSummary, opsInbox, opsSwitch } from '../test/ops-fixtures';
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

/** 事项 around its lists: how the repairs are, what was done, the changes in effect and the switches. */
describe('事项 records', () => {
  const facts = async () => {
    await screen.findByRole('region', { name: '现在少了什么' });
    return document.querySelector('.pc-facts');
  };

  it("shows the assistant's last read and when Claude last came, and no word of trouble while there is none", async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/items');
    expect((await facts())?.textContent).toBe('助理上次读取 3小时前Claude 上次来修 3小时前');
  });

  it('says when the repairs are held back, when Claude does not answer and when the rules are not in force', async () => {
    freezeClock();
    const { health } = opsInbox();
    serve({
      ...healthy(),
      inbox: opsInbox({
        policy: 'draft',
        switches: [opsSwitch('agent_mode', { value: 'read_only', stored: 'read_only' }), opsSwitch('mcp_command')],
        health: { ...health, agent_stopped: true, repair_seen_at: undefined, repair_unanswered: true },
      }),
    });
    renderApp('#/items');
    const line = await facts();
    expect(line).toHaveTextContent('Claude 上次来修 还没有');
    expect(line).toHaveTextContent('自动修复 停着（只看不动）');
    expect(line).toHaveTextContent('Claude 叫了还没有来');
    expect(line).toHaveTextContent('运维规则 还是草稿，不会自动修');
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
    await openPart('开关');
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
            purpose: 'decide',
            item: 'opsItems/M-17',
            target: 'yes',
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
    expect(rows[0]).toHaveTextContent('「手机」验证：对一件事做决定（M-17 · 可以）');
    expect(rows[1]).toHaveTextContent('登记了「安全密钥」');
    expect(rows[2]).toHaveTextContent('移除了「笔记本」');
    expect(within(line).getByRole('link', { name: '管理通行密钥 →' })).toHaveAttribute('href', '#/apps/home');
    view.unmount();
    serve({ ...healthy(), inbox: opsInbox() });
    renderApp('#/items');
    await screen.findByRole('button', { name: '开关' });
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
            reason: 'forbidden_request',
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
    await openPart('开关');
    const changes = await screen.findByRole('region', { name: '生效中的改动' });
    expect(
      within(changes)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual([
      '自动修复：只看不动 · 收到只能在 Home 上做的请求后自动降低 · 直到你在「开关」里调高',
      '经助理指挥：关闭 · 经助理的指令 · 直到你在「开关」里调高',
    ]);
    // Raising takes a passkey in 开关: nothing to undo here.
    expect(within(changes).queryByRole('button')).toBeNull();
  });

  it('lists what Home and Claude did lately, newest first, each under who did it and leading to its item', async () => {
    freezeClock();
    serve({
      ...healthy(),
      inbox: opsInbox({
        activity: [
          activity('fix_merged', { at: '2026-09-29T13:40:00.000Z' }),
          activity('backup_now', {
            at: '2026-09-29T13:35:00.000Z',
            item: 'opsItems/M-16',
            app: 'watch',
            code: 'backup_stale',
            op_title: '立即备份',
          }),
        ],
      }),
    });
    renderApp('#/items');
    const records = await screen.findByRole('group', { name: '最近做了什么' });
    // Under their day (the browser's day is 9月30日 in these tests).
    expect(within(records).getByRole('heading', { level: 3 })).toHaveTextContent(/^9\/29 周二/);
    expect(
      within(records)
        .getAllByRole('link')
        .map((row) => [row.textContent, row.getAttribute('href')]),
    ).toEqual([
      [expect.stringMatching(/Claude.*改动已合入，邮件 › 收件的「新邮件没有进来」/), '#/items/M-17'],
      [expect.stringMatching(/Home.*立即备份，网页监视的「备份过旧」/), '#/items/M-16'],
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
    await openPart('开关');
    const agent = await screen.findByRole('group', { name: '自动修复' });
    expect(within(agent).getByRole('button', { name: '允许' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(within(agent).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(set).toHaveLength(1));
    expect(set[0]?.path).toBe('/api/v1/opsSwitches/agent_mode:set');
    expect(JSON.parse(set[0]?.body ?? '{}')).toEqual({
      value: 'off',
      request_id: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
  });

  it('raises a switch with a proof for exactly that value', async () => {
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
              reason: 'forbidden_request',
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
    await openPart('开关');
    expect(await screen.findByRole('group', { name: '经助理指挥' })).toHaveTextContent(
      '收到只能在 Home 上做的请求后自动降低',
    );
    await user.click(within(screen.getByRole('group', { name: '自动修复' })).getByRole('button', { name: '允许' }));
    await user.click(
      within(screen.getByRole('dialog', { name: '把自动修复调高为「允许」' })).getByRole('button', {
        name: '用通行密钥确认',
      }),
    );
    await waitFor(() => expect(set).toHaveLength(1));
    expect(JSON.parse(set[0]?.body ?? '{}')).toMatchObject({ value: 'allow_t1', proof: SECRET });
  });

  it('reads the inbox once on every tab', async () => {
    freezeClock();
    const inbox = opsInbox({ items: [askedItem(), itemSummary({ name: 'opsItems/M-18' })] });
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
