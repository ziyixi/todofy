import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CopyButton, Meter } from '../components/ui';
import { RouteError } from './RouteError';
import { overview, recommendationReport, setup, summaryReport } from '../test/fixtures';
import { apiError, mockApi, renderApp } from '../test/harness';

describe('digest page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-09-28T14:00:00Z') });
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const stored = {
    'GET /api/v1/latestReports': {
      name: 'latestReports',
      summary: summaryReport(),
      recommendations: [recommendationReport()],
    },
  };

  it('shows the mail, the report and the tasks on one board', async () => {
    mockApi(stored);
    renderApp('/digest');
    const report = await screen.findByRole('region', { name: '今天的日报' });
    expect(report).toHaveTextContent('今天有 3 封账单提醒。');
    expect(report).toHaveTextContent('正常');
    const tasks = screen.getByRole('region', { name: '推荐先做的' });
    expect(
      within(tasks)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['1缴纳季度税', '2续订域名']);
    expect(within(screen.getByRole('list', { name: '一封信走进日报的步骤' })).getAllByRole('listitem')).toHaveLength(4);
    expect(screen.getByRole('region', { name: '写一份摘要要多久' })).toHaveTextContent('18 秒');
  });

  it('opens the whole report and its raw JSON in one window', async () => {
    const user = userEvent.setup();
    mockApi(stored);
    renderApp('/digest');
    await user.click(await screen.findByRole('button', { name: '看全文' }));
    const summary = screen.getByRole('dialog', { name: '今天的日报' });
    // The raw JSON is the wire JSON the newsletter gets, not the client's message.
    expect(JSON.parse(within(summary).getByText(/"computed_at"/).textContent ?? '')).toEqual(summaryReport());
    // Making it again takes the window's place: windows never stack.
    await user.click(within(summary).getByRole('button', { name: '重新生成日报' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const again = screen.getByRole('dialog', { name: '重新生成今天的日报' });
    expect(within(again).getByRole('button', { name: '重新生成' })).toBeInTheDocument();
  });

  it('dates a delayed report and offers to make a fresh one without writing on its own', async () => {
    const user = userEvent.setup();
    vi.setSystemTime(Date.parse('2026-09-30T15:30:00Z'));
    const { calls } = mockApi(stored);
    renderApp('/digest');
    const panel = await screen.findByRole('region', { name: /9月28日的日报/ });
    expect(panel).toHaveTextContent('不是今天的');
    expect(panel).not.toHaveTextContent('正常');
    expect(within(panel).getByRole('button', { name: '现在生成日报' })).toBeInTheDocument();
    await user.click(within(panel).getByRole('button', { name: '看全文' }));
    const full = screen.getByRole('dialog', { name: /9月28日的日报/ });
    expect(full).toHaveTextContent('不是今天的');
    await user.click(within(full).getByRole('button', { name: '现在生成日报' }));
    expect(screen.getByRole('dialog', { name: '生成今天的日报' })).toBeInTheDocument();
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('keeps a late report’s original warning visible', async () => {
    vi.setSystemTime(Date.parse('2026-09-30T15:30:00Z'));
    // The generated wire type requires this exact legacy sentence and a zero task count.
    const summary =
      "As there is no new task in the last 24 hours, there will have no summary. Please check your service as it's highly not possible that there is no new task in the last 24 hours.\n";
    mockApi({
      'GET /api/v1/latestReports': {
        name: 'latestReports',
        summary: summaryReport({ status: 'empty_window', summary, task_count: 0, model: '' }),
      },
    });
    renderApp('/digest');
    const panel = await screen.findByRole('region', { name: /9月28日的日报/ });
    expect(panel).toHaveTextContent('不是今天的，窗口内没有邮件');
  });

  it('opens the reasons of the recommended tasks', async () => {
    const user = userEvent.setup();
    mockApi(stored);
    renderApp('/digest');
    await user.click(await screen.findByRole('button', { name: '看理由' }));
    const tasks = screen.getByRole('dialog', { name: '推荐任务 · 前 10 项' });
    expect(tasks).toHaveTextContent('10 月 15 日截止');
    expect(within(tasks).getByText('newsletter 收到的原始 JSON')).toBeInTheDocument();
  });

  it('shows the first recommended tasks on the board and all of them in the window', async () => {
    const user = userEvent.setup();
    const tasks = [1, 2, 3, 4, 5].map((rank) => ({ rank, title: `样例 ${rank}`, reason: '样例理由' }));
    const reports = { ...stored['GET /api/v1/latestReports'], recommendations: [recommendationReport({ tasks })] };
    mockApi({ ...stored, 'GET /api/v1/latestReports': reports });
    renderApp('/digest');
    const panel = await screen.findByRole('region', { name: '推荐先做的' });
    expect(within(panel).getAllByRole('listitem')).toHaveLength(3);
    await user.click(within(panel).getByRole('button', { name: '全部 5 件' }));
    expect(within(screen.getByRole('dialog')).getAllByText('样例理由')).toHaveLength(5);
  });

  it('makes the ten picks the daily brief reads, in plain words, and shows a rate limit', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /api/v1/latestReports': { name: 'latestReports' },
      'POST /api/v1/latestReports:recompute': apiError(429, 'RATE_LIMITED', 'req-429'),
    });
    renderApp('/digest');
    expect(await screen.findByText(/还没有日报/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '现在生成推荐' }));
    const dialog = screen.getByRole('dialog', { name: '生成推荐' });
    expect(dialog).toHaveTextContent('最多 10 件。每日简报下次读的就是这一份。');
    expect(dialog).not.toHaveTextContent(/REPORT_|newsletter|\?top/);
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: '生成' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('RATE_LIMITED');
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toMatchObject({ kind: 'recommendation', top_n: 10 });
  });

  it('repeats the same recompute with the same action id after a network failure, UNAVAILABLE or RATE_LIMITED', async () => {
    const user = userEvent.setup();
    const replies: object[] = [
      new Error('offline'),
      apiError(503, 'UNAVAILABLE'),
      apiError(429, 'RATE_LIMITED'),
      { summary: summaryReport() },
    ];
    const { calls } = mockApi({
      'GET /api/v1/latestReports': { name: 'latestReports' },
      'POST /api/v1/latestReports:recompute': () => replies.shift()!,
    });
    renderApp('/digest');
    await user.click(await screen.findByRole('button', { name: '现在生成日报' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent('每日简报下次读的就是这一份');
    for (const code of ['NETWORK_ERROR', 'UNAVAILABLE', 'RATE_LIMITED']) {
      await user.click(within(dialog).getByRole('button', { name: '生成' }));
      expect(await within(dialog).findByRole('alert')).toHaveTextContent(code);
    }
    await user.click(within(dialog).getByRole('button', { name: '生成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    // TodofyCore stores only a computed report (RecomputeReportRequest.request_id): every retry is the same request.
    const ids = calls
      .filter((call) => call.method === 'POST')
      .map((call) => (call.body as { request_id: string }).request_id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(1);
  });

  it('shows the picks the daily brief reads, not a shorter list made earlier', async () => {
    const user = userEvent.setup();
    const short = recommendationReport({ top_n: 3, tasks: [{ rank: 1, title: '旧的一件', reason: '样例理由' }] });
    const reports = { ...stored['GET /api/v1/latestReports'], recommendations: [short, recommendationReport()] };
    mockApi({ 'GET /api/v1/latestReports': reports });
    renderApp('/digest');
    const panel = await screen.findByRole('region', { name: '推荐先做的' });
    expect(within(panel).getAllByRole('listitem')).toHaveLength(2);
    expect(panel).not.toHaveTextContent('旧的一件');
    await user.click(within(panel).getByRole('button', { name: '看理由' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '重新生成推荐' }));
    const again = screen.getByRole('dialog', { name: '重新生成推荐' });
    expect(within(again).getByRole('button', { name: '重新生成' })).toBeInTheDocument();
  });

  it('recomputes the summary without a top', async () => {
    const user = userEvent.setup();
    const { calls } = mockApi({
      'GET /api/v1/latestReports': { name: 'latestReports' },
      'POST /api/v1/latestReports:recompute': { summary: summaryReport() },
    });
    renderApp('/digest');
    await user.click(await screen.findByRole('button', { name: '现在生成日报' }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '生成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.path).toBe('/api/v1/latestReports:recompute');
    expect(Object.keys(post?.body as object)).toEqual(['kind', 'request_id']);
    expect(post?.body).toMatchObject({ kind: 'summary' });
  });
});

describe('budget and health pages', () => {
  it('shows Gemini usage and no Todoist window', async () => {
    mockApi({});
    renderApp('/budget');
    const gemini = await screen.findByRole('region', { name: '模型用量' });
    expect(within(gemini).getByRole('meter', { name: '今日 token' })).toHaveAttribute(
      'aria-valuenow',
      String(181_233 + 4096),
    );
    expect(gemini).toHaveTextContent('gemini-3.8-flash');
    expect(screen.queryByRole('region', { name: 'Todoist' })).not.toBeInTheDocument();
  });

  it('marks the budget once summaries wait for the next day, though the reports’ share is left', async () => {
    const gemini = { ...overview().gemini, used_tokens: 2_391_000, held_summary_count: 135 };
    mockApi({ 'GET /api/v1/serviceStatus': overview({ gemini }) });
    renderApp('/budget');
    const usage = await screen.findByRole('region', { name: '模型用量' });
    expect(within(usage).getByRole('meter', { name: '今日 token' })).toHaveClass('tone-danger');
    expect(usage).toHaveTextContent('摘要最多用到2,400,000，其余留给日报');
    expect(usage).toHaveTextContent('推迟到次日的摘要135 封');
  });

  it('shows the email and report fallback orders independently', async () => {
    const emailModels = ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.7-flash'];
    const reportsModels = overview().gemini!.models!;
    mockApi({ 'GET /api/v1/serviceStatus': overview({ gemini: { ...overview().gemini, email_models: emailModels } }) });
    renderApp('/budget');
    const gemini = await screen.findByRole('region', { name: '模型用量' });
    const orders = within(gemini).getAllByRole('list');
    expect(within(gemini).getByText('逐封邮件摘要模型顺序')).toBeInTheDocument();
    expect(within(gemini).getByText('日报与推荐模型顺序')).toBeInTheDocument();
    for (const [index, models] of [emailModels, reportsModels].entries()) {
      const items = within(orders[index]!).getAllByRole('listitem');
      expect(items.map((item) => within(item).getByText(/gemini-/).textContent)).toEqual(models);
      expect(items[0]).toHaveTextContent('首选');
      expect(within(orders[index]!).getAllByText('首选')).toHaveLength(1);
    }
  });

  it('shows an old response without an email chain as unavailable', async () => {
    mockApi({});
    renderApp('/budget');
    const gemini = await screen.findByRole('region', { name: '模型用量' });
    const emailFact = within(gemini).getByText('逐封邮件摘要模型顺序').parentElement!;
    expect(emailFact).toHaveTextContent('未提供');
    expect(within(emailFact).queryByRole('list')).not.toBeInTheDocument();
    expect(within(gemini).getAllByRole('list')).toHaveLength(1);
    expect(within(gemini).getByText('gemini-3.8-flash')).toBeInTheDocument();
  });

  it('shows the build, flags and active counts', async () => {
    mockApi({
      'GET /api/v1/serviceStatus': overview({ switches: { ...overview().switches, processing_paused: true } }),
    });
    renderApp('/status');
    const worker = await screen.findByRole('region', { name: 'Worker' });
    expect(within(worker).getByRole('link')).toHaveAttribute(
      'href',
      'https://github.com/ziyixi/todofy/commit/0123456789abcdef0123456789abcdef01234567',
    );
    expect(screen.getByText('暂停处理：开')).toBeInTheDocument();
    expect(screen.getByRole('status', { name: '运行异常' })).toHaveTextContent('处理已暂停');
  });

  it('shows the reason when the status cannot be read', async () => {
    mockApi({ 'GET /api/v1/serviceStatus': apiError(503, 'UNAVAILABLE', 'req-ov') });
    renderApp('/status');
    expect(await screen.findByRole('alert')).toHaveTextContent('req-ov');
  });
});

describe('setup page', () => {
  it('shows webhook addresses and which secrets are configured, never their values', async () => {
    const configured = { mail_webhook_token: true, report_basic_auth: true, model_router: true };
    mockApi({ 'GET /api/v1/integration': setup({ configured }) });
    renderApp('/setup');
    expect(await screen.findByText('https://todofy-hooks.example.test/hooks/mail')).toBeInTheDocument();
    const secrets = screen.getByRole('region', { name: '密钥与配置' });
    expect(within(secrets).queryByText('TODOIST_API_KEY')).not.toBeInTheDocument();
    expect(within(secrets).queryByText('TODOIST_DEFAULT_PROJECT_ID')).not.toBeInTheDocument();
    expect(within(secrets).getByText('MODEL_ROUTER').closest('li')).toHaveTextContent('已配置');
  });
});

describe('more page', () => {
  it('links the secondary pages', async () => {
    mockApi({});
    renderApp('/more');
    const main = await screen.findByRole('main');
    expect(
      within(main)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/budget', '/status', '/setup']);
  });
});

describe('not found, route error and shared UI primitives', () => {
  it('renders NotFoundPage for unknown paths with a way back', async () => {
    mockApi({});
    renderApp('/unknown/route');
    expect(await screen.findByText('没有这个页面')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '看日报' })).toHaveAttribute('href', '/digest');
  });

  it('renders RouteError when a route component throws', () => {
    function Broken(): never {
      throw new Error('渲染崩溃');
    }
    const router = createMemoryRouter([{ path: '/', element: <Broken />, errorElement: <RouteError /> }], {
      initialEntries: ['/'],
    });
    render(<RouterProvider router={router} />);
    expect(screen.getByRole('heading', { name: '页面出错了' })).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('渲染崩溃');
    expect(screen.getByRole('button', { name: '重新加载' })).toBeInTheDocument();
  });

  it('applies ok, warn and danger tones on Meter thresholds', () => {
    render(
      <>
        <Meter label="正常用量" value={50} max={100} detail="50%" />
        <Meter label="预警用量" value={80} max={100} detail="80%" />
        <Meter label="超额用量" value={120} max={100} detail="120%" />
        <Meter label="零上限" value={10} max={0} detail="0%" />
      </>,
    );
    expect(screen.getByRole('meter', { name: '正常用量' })).toHaveClass('tone-ok');
    expect(screen.getByRole('meter', { name: '预警用量' })).toHaveClass('tone-warn');
    const danger = screen.getByRole('meter', { name: '超额用量' });
    expect(danger).toHaveClass('tone-danger');
    expect(danger).toHaveAttribute('aria-valuenow', '100');
    expect(screen.getByRole('meter', { name: '零上限' })).toHaveClass('tone-ok');
  });

  it('updates CopyButton label on clipboard success and handles clipboard failure', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<CopyButton value="evt-id-1" label="事件 ID" />);
    const button = screen.getByRole('button', { name: '复制事件 ID' });
    await user.click(button);
    expect(writeText).toHaveBeenCalledWith('evt-id-1');
    expect(screen.getByRole('button', { name: '已复制事件 ID' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '已复制事件 ID' }));
    expect(screen.getByRole('button', { name: '复制事件 ID' })).toBeInTheDocument();
  });
});
