import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CanaryRun } from '../../../worker/src/api-types.ts';
import type { GuardAppView, GuardView } from '../../../worker/src/api-types.ts';
import { canaryActive, canaryDisabled, guardShed, healthy, type Scenario } from '../test/fixtures';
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
  type Handler,
  PATHS,
} from '../test/harness';
import { canaryConfirmText } from './CanaryRun';

const STARTED: CanaryRun = {
  ...canaryActive().ops.canary.active!,
  run_id: 'canary-manual-20260929T170000Z',
  phase: 'starting',
  queued_at: null,
};

/**
 * Opens an app's page on `scenario` (Home's own by default, where the canary runs; a guarded app's for its shed);
 * `mutation` answers the POSTs. `actions` is the canary's group on Home's page, the 操作 section on another.
 */
async function open(scenario: Scenario | (() => Scenario), mutation: Handler, app = 'home') {
  freezeClock();
  const calls = serve(scenario, mutation);
  renderApp(`#/apps/${app}`);
  const actions =
    app === 'home'
      ? await screen.findByRole('group', { name: '手动运行金丝雀' })
      : await screen.findByRole('region', { name: '操作' });
  return { calls, actions, user: userEvent.setup() };
}

const posts = (calls: Call[]) => calls.filter((call) => call.method === 'POST');

describe("the canary run and the guard on the apps' pages", () => {
  it('confirms a canary run with the exact text and sends it with the CSRF token', async () => {
    const { calls, actions, user } = await open(healthy(), () => json({ run: STARTED }));
    const button = within(actions).getByRole('button', { name: '立即运行金丝雀' });
    await user.click(button);

    const dialog = screen.getByRole('dialog', { name: '立即运行金丝雀？' });
    expect(dialog).toHaveAccessibleDescription(canaryConfirmText(3));
    expect(within(dialog).getByText(canaryConfirmText(3))).toBeInTheDocument();
    expect(canaryConfirmText(3)).toBe(
      '调用 Mail Hero 直接创建一封固定内容的合成测试邮件（不经过来源转发、Email Routing 收件、原件保存与解析），经正常投递链路发给 Todofy；Todofy 按正常流程调用当前邮件模型生成摘要并校验（暂时性失败最多尝试 3 次，计入模型预算），不创建任务、不进入列表或提醒。本 UTC 日还可手动运行 3 次。',
    );
    // Focus starts on 取消, so Enter never confirms by accident.
    expect(within(dialog).getByRole('button', { name: '取消' })).toHaveFocus();
    expect(posts(calls)).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: '确认运行' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const [post] = posts(calls);
    expect(post).toMatchObject({ path: PATHS.canary });
    // One AIP-155 request_id for the owner's action.
    expect(post?.body).toMatch(/^\{"request_id":"[0-9a-f-]{36}"\}$/);
    expect(post?.headers['x-csrf-token']).toBe('1');
    expect(post?.headers['content-type']).toBe('application/json');
    expect(post?.init).toMatchObject({ credentials: 'same-origin', redirect: 'error' });
    expect(within(actions).getByRole('status')).toHaveTextContent(
      '已启动金丝雀 canary-manual-20260929T170000Z（启动中），之后每 30 分钟检查一次进度。',
    );
    expect(button).toHaveFocus();
  });

  it('shows csrf_failed without retrying and shows the error', async () => {
    const { calls, actions, user } = await open(healthy(), () =>
      apiError(403, 'csrf_failed', '页面安全校验失败', 'bbbbbbbbbbbbbbbb'),
    );
    await user.click(within(actions).getByRole('button', { name: '立即运行金丝雀' }));
    await user.click(screen.getByRole('button', { name: '确认运行' }));

    expect(await within(actions).findByRole('alert')).toHaveTextContent(
      '未能启动金丝雀：页面安全校验失败（请求 bbbbbbbbbbbbbbbb）',
    );
    expect(posts(calls)).toHaveLength(1);
  });

  it('reports canary_active without retrying', async () => {
    const { calls, actions, user } = await open(healthy(), () => apiError(409, 'canary_active', '已有金丝雀正在运行'));
    await user.click(within(actions).getByRole('button', { name: '立即运行金丝雀' }));
    await user.click(screen.getByRole('button', { name: '确认运行' }));

    expect(await within(actions).findByRole('alert')).toHaveTextContent('未能启动金丝雀：已有金丝雀正在运行');
    expect(posts(calls)).toHaveLength(1);
  });

  it('says why a manual run did not start at once (paused or unavailable)', async () => {
    const waiting: CanaryRun = { ...STARTED, start_code: 'send_paused' };
    let current = healthy();
    const { actions, user } = await open(
      () => current,
      () => {
        // The Worker keeps the 14 newest runs (CanaryView.recent's max_items).
        const canary = {
          ...current.ops.canary,
          active: waiting,
          today: waiting,
          recent: [waiting, ...current.ops.canary.recent].slice(0, 14),
          manual_today: 1,
        };
        const mail = current.flows.flows[0]!;
        current = {
          ...current,
          ops: { ...current.ops, canary },
          flows: {
            ...current.flows,
            flows: [{ ...mail, canary: { ...canary, last_ok_at: null } }, ...current.flows.flows.slice(1)],
          },
        };
        return json({ run: waiting });
      },
    );
    await user.click(within(actions).getByRole('button', { name: '立即运行金丝雀' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '确认运行' }));
    await waitFor(() =>
      expect(within(actions).getByRole('status')).toHaveTextContent(
        '未能立即启动金丝雀 canary-manual-20260929T170000Z：投递已强制暂停；截止前每 30 分钟重试一次。',
      ),
    );
    // The mail flow's canary block shows the same run, waiting to be queued.
    await user.click(screen.getByRole('link', { name: '流程' }));
    const mail = await screen.findByRole('article', { name: '邮件 → 任务' });
    await user.click(within(mail).getByRole('button', { name: '展开 邮件 → 任务' }));
    const steps = within(within(mail).getByRole('list', { name: '运行阶段' })).getAllByRole('listitem');
    expect(steps[1]?.textContent).toBe('已排队进行中等待：投递已强制暂停（每 30 分钟重试，直到截止）');
  });

  it('keeps the canary button focusable but inert while a run is active', async () => {
    const { calls, actions, user } = await open(canaryActive(), () => json({}));
    const button = within(actions).getByRole('button', { name: '立即运行金丝雀' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription(
      '已有运行 canary-manual-20260929T165500Z 正在进行，结束后才能再次运行。',
    );
    await user.click(button);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
  });

  it('disables the canary button while CANARY_ENABLED=false, even with a run in progress', async () => {
    const { calls, actions, user } = await open(canaryDisabled(), () => json({}));
    const button = within(actions).getByRole('button', { name: '立即运行金丝雀' });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute('aria-disabled');
    expect(button).toHaveAccessibleDescription('金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false），不能手动运行。');
    await user.click(button);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(posts(calls)).toHaveLength(0);
  });

  it("shows the Worker's canary_disabled refusal (switched off since the page loaded)", async () => {
    const { calls, actions, user } = await open(healthy(), () =>
      apiError(400, 'canary_disabled', '金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false）', 'dddddddddddddddd'),
    );
    await user.click(within(actions).getByRole('button', { name: '立即运行金丝雀' }));
    await user.click(screen.getByRole('button', { name: '确认运行' }));

    expect(await within(actions).findByRole('alert')).toHaveTextContent(
      '未能启动金丝雀：金丝雀已关闭（DASHBOARD_CANARY_ENABLED=false）（请求 dddddddddddddddd）',
    );
    expect(posts(calls)).toHaveLength(1);
  });

  it('stops manual runs at the daily limit', async () => {
    const scenario = healthy();
    const { actions } = await open(
      { ...scenario, ops: { ...scenario.ops, canary: { ...scenario.ops.canary, manual_today: 3 } } },
      () => json({}),
    );
    const button = within(actions).getByRole('button', { name: '立即运行金丝雀' });
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveAccessibleDescription('本 UTC 日的 3 次手动运行已用完。');
  });

  it('targets only the selected service and shows its failed receipt', async () => {
    const guard: GuardView = guardShed().ops.guard;
    const { calls, actions, user } = await open(healthy(), () => json({ guard }), 'todofy');
    await user.click(await within(actions).findByRole('button', { name: '邮件 › 摘要：延后 24 小时' }));
    const dialog = screen.getByRole('dialog', { name: '邮件 › 摘要：延后非关键工作？' });
    expect(dialog).toHaveTextContent('只对邮件 › 摘要生效，24 小时后自动结束');
    await user.click(within(dialog).getByRole('button', { name: '确认' }));
    await waitFor(() =>
      expect(
        within(actions)
          .getAllByRole('alert')
          .some((item) => item.textContent?.includes('邮件 › 摘要下发失败')),
      ).toBe(true),
    );
    expect(posts(calls)).toHaveLength(1);
    expect(JSON.parse(posts(calls)[0]?.body ?? '{}')).toMatchObject({ app: 'todofy', level: 'shed' });
  });

  it("states what Personal MCP's shed defers, and what it never does", async () => {
    const scenario = healthy();
    const normal = scenario.ops.guard.apps.todofy as GuardAppView;
    const guard: GuardView = {
      ...scenario.ops.guard,
      apps: { ...scenario.ops.guard.apps, 'personal-mcp': { ...normal, last_call_at: null } },
    };
    const { actions, user } = await open(
      { ...scenario, ops: { ...scenario.ops, guard } },
      () => json({ guard }),
      'personal-mcp',
    );
    await user.click(await within(actions).findByRole('button', { name: '个人 MCP：延后 24 小时' }));
    const dialog = screen.getByRole('dialog', { name: '个人 MCP：延后非关键工作？' });
    expect(dialog).toHaveTextContent('检查间隔延长到 15 分钟');
    expect(dialog).toHaveTextContent('工具调用、订阅、回调投递与重试和备份不受影响');
  });

  it('restores only Mail Hero with the passkey and states the automatic override expiry', async () => {
    installAuthenticator();
    const scenario = guardShed();
    const { calls, actions, user } = await open(
      scenario,
      (call) => passkeyAnswer(call) ?? json({ guard: healthy().ops.guard }),
      'mail-hero',
    );
    await user.click(await within(actions).findByRole('button', { name: '邮件 › 收件：恢复' }));
    const dialog = screen.getByRole('dialog', { name: '邮件 › 收件：恢复正常执行？' });
    expect(dialog).toHaveTextContent('其他服务保持原状态');
    expect(dialog).toHaveTextContent('00:00 UTC');
    await user.click(within(dialog).getByRole('button', { name: '用通行密钥确认' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const override = posts(calls).find((call) => call.path === PATHS.guard);
    expect(JSON.parse(override?.body ?? '{}')).toMatchObject({ app: 'mail-hero', level: 'normal', proof: SECRET });
    const assertion = posts(calls).find((call) => call.path.endsWith(':startPasskeyAssertion'));
    expect(JSON.parse(assertion?.body ?? '{}')).toEqual({ purpose: { kind: 'guard_clear', app: 'mail-hero' } });
  });

  it('closes on Escape without sending and returns focus; Tab stays inside the dialog', async () => {
    const { calls, actions, user } = await open(healthy(), () => json({}), 'mail-hero');
    const button = await within(actions).findByRole('button', { name: '邮件 › 收件：延后 24 小时' });
    button.focus();
    await user.keyboard('{Enter}');

    const dialog = screen.getByRole('dialog', { name: '邮件 › 收件：延后非关键工作？' });
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: '确认' })).toHaveFocus();
    await user.tab();
    expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(dialog).getByRole('button', { name: '确认' })).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(button).toHaveFocus();
    expect(posts(calls)).toHaveLength(0);
  });
});
