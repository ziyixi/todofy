import { screen, waitFor } from '@testing-library/react';
import { apiError, freezeClock, installFetch, json, renderApp, serve, PATHS } from '../test/harness';
import { healthy, oneWarning, todofyUnreachable, withCodex, withLinkOnly, type Scenario } from '../test/fixtures';

async function showApps(scenario: Scenario) {
  freezeClock();
  serve(scenario);
  renderApp('#/apps');
  await waitFor(() => expect(card('邮件 › 收件').querySelector('.skeleton-line')).toBeNull());
}

/** An app's card in 应用, named by the app, its description, then what it says. */
const card = (name: string) => screen.getByRole('link', { name: new RegExp(`^${name}，`) });

/** What a card says after the app's description. */
const says = (name: string) => card(name).getAttribute('aria-label')?.split('：').at(-1);

/** `scenario` with one entry's state added or changed. */
function withEntry(id: string, patch: Partial<Scenario['home']['entries'][number]>): Scenario {
  const scenario = healthy();
  const state = {
    id,
    level: 'ok' as const,
    reason: null,
    checked_at: scenario.home.generated_at,
    consecutive_failures: 0,
    top_signals: [],
    metric: null,
    ...patch,
  };
  const entries = scenario.home.entries.filter((entry) => entry.id !== id);
  return { ...scenario, home: { ...scenario.home, entries: [...entries, state] } };
}

describe("an app's card", () => {
  it('has one status mark and one number, never a made-up green for what Home does not read', async () => {
    await showApps(healthy());
    expect(card('邮件 › 收件')).toHaveTextContent('正常 · 今日收件 37');
    expect(says('邮件 › 摘要')).toBe('正常，24 小时 41 封，打开应用');
    expect(says('短链接')).toBe('正常，响应 40 ms，打开应用');
    expect(says('网页监视')).toBe('未知，打开应用');
  });

  it("shows a background service's number like any app's, and opens its page here", async () => {
    await showApps(
      withEntry('personal-mcp', { metric: { kind: 'counter', name: 'active_subscriptions', value: 0 } }),
    );
    expect(says('个人 MCP')).toBe('正常，当前订阅 0，查看应用页');
    expect(card('个人 MCP')).toHaveAttribute('href', '#/apps/personal-mcp');
  });

  it('says why first when an app is not ok', async () => {
    await showApps(oneWarning());
    expect(says('邮件 › 摘要')).toBe('需关注，模型预算超过 80%，打开应用');
    expect(says('邮件 › 收件')).toMatch(/^正常/);
  });

  it('greys only the unreachable app and says why', async () => {
    await showApps(todofyUnreachable());
    expect(says('邮件 › 摘要')).toBe('无法连接，连续 2 次，打开应用');
    expect(says('邮件 › 收件')).toMatch(/^正常/);
  });

  it('opens the Codex service on its own page, which leads to the Model Router console', async () => {
    await showApps(withCodex());
    expect(says('Codex 推理')).toMatch(/^正常/);
    expect(card('Codex 推理')).toHaveAttribute('href', '#/apps/codex-gateway');
  });

  it('shows a link-only entry by its host: no status, no fake green', async () => {
    await showApps(withLinkOnly());
    const link = card('Link Demo');
    expect(link).toHaveAccessibleName(/，link-demo\.ziyixi\.science，打开应用$/);
    expect(link).toHaveTextContent('link-demo.ziyixi.science');
    expect(link.querySelector('.level')).toBeNull();
  });

  it('shows fresh Fleet and Newsletter monitoring without claiming provider success', async () => {
    await showApps(withEntry('fleet', { metric: { kind: 'counter', name: 'heartbeat_age_seconds', value: 60 } }));
    expect(says('服务器')).toBe('正常，距主机报告 1 分钟，打开应用');
  });

  it('counts what the Newsletter engine has queued, and never says a mail was sent', async () => {
    await showApps(withEntry('newsletter', { metric: { kind: 'counter', name: 'queued_count', value: 3 } }));
    expect(says('Newsletter 引擎')).toBe('正常，排队 3，查看应用页');
    expect(screen.queryByText('邮件成功')).toBeNull();
  });

  it('is a link while its status loads, with a skeleton line', async () => {
    freezeClock();
    const scenario = healthy();
    installFetch((call) =>
      call.path === PATHS.registry ? json(scenario.registry) : new Promise<Response>(() => undefined),
    );
    renderApp('#/apps');
    const mail = await screen.findByRole('link', { name: /^邮件 › 收件，[^：]+，打开应用$/ });
    expect(mail).toHaveAttribute('href', 'https://mail-hero.ziyixi.science/');
    expect(mail.querySelector('.skeleton-line')).not.toBeNull();
  });

  it('says 未知 when the view fails, keeping the links', async () => {
    freezeClock();
    const scenario = healthy();
    installFetch((call) =>
      call.path === PATHS.registry ? json(scenario.registry) : apiError(503, 'unavailable', '服务暂时不可用'),
    );
    renderApp('#/apps');
    expect(await screen.findByRole('alert')).toHaveTextContent('无法加载数据：服务暂时不可用');
    await waitFor(() => expect(says('邮件 › 收件')).toBe('未知，打开应用'));
    expect(card('邮件 › 收件')).toHaveAttribute('href', 'https://mail-hero.ziyixi.science/');
    expect(screen.getByRole('link', { name: '详情：邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
  });
});
