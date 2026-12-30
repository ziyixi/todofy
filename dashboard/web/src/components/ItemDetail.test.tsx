import { screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { healthy } from '../test/fixtures';
import { activity, askedOpsItem, asking, itemSummary, opsInbox, opsItem, report } from '../test/ops-fixtures';
import { freezeClock, renderApp, serve } from '../test/harness';

type Item = ReturnType<typeof opsItem>;

function show(patch: Partial<Item> = {}, open: ReturnType<typeof itemSummary>[] = []) {
  freezeClock();
  serve({ ...healthy(), inbox: opsInbox({ items: open }), item: opsItem(patch) });
  return renderApp('#/items/M-17');
}
const head = async () => (await screen.findByRole('heading', { level: 1, name: /：/ })).parentElement as HTMLElement;
const texts = (name: string) =>
  within(screen.getByRole('region', { name }))
    .getAllByRole('listitem')
    .map((row) => row.textContent);

/** One item in full: what it costs, who has it, what was tried, what hangs behind it, its evidence and its history. */
describe('one item of 事项', () => {
  it('says what it is and costs by its card, who has it, since when and how often lately', async () => {
    show({ openings: ['2026-09-29T14:00:00.000Z', '2026-09-10T14:00:00.000Z'] });
    const top = await head();
    expect(within(top).getByRole('heading')).toHaveTextContent('邮件 › 收件：新邮件没有进来');
    expect(top.querySelectorAll('.pill')).toHaveLength(1);
    expect(top).toHaveTextContent('Claude 在修');
    expect(top).toHaveTextContent('M-17 · 开始于');
    expect(top).toHaveTextContent('30 天里第 2 次');
    expect(within(top).getByRole('link', { name: '邮件 › 收件 的应用页 →' })).toHaveAttribute(
      'href',
      '#/apps/mail-hero',
    );
    // Nothing is asked of the owner.
    expect(screen.queryByRole('region', { name: /^要你/ })).toBeNull();
  });

  it('says when Claude comes back to what it did not repair, with what it found', async () => {
    show({
      state: 'new',
      report: report({ result: 'failed', summary: '合成：测试还是红的。', pull_request: 42 }),
      retry_at: '2026-09-30T01:00:00.000Z',
    });
    const top = await head();
    expect(top).toHaveTextContent('Claude 上次没修好，会再来');
    expect(top).toHaveTextContent(/最早 .*9:00 再来修/);
    expect(texts('试过什么')).toEqual([expect.stringMatching(/^Claude：没有修好（改动 #42）合成：测试还是红的。/)]);
  });

  it("shows Home's own tries with whether they helped, and what the owner said and answered", async () => {
    show({
      report: asking({ answer: false }),
      owner_note: { text: '<b>先别动</b>\n等我回来', at: '2026-09-29T15:40:00.000Z' },
      runs: [
        {
          run_id: 'op-synthetic-1',
          app: 'mail-hero',
          op: 'retry_failed_deliveries',
          op_title: '重试失败投递',
          state: 'succeeded',
          code: null,
          verify: 'failed',
          at: '2026-09-29T14:10:00.000Z',
          finished_at: '2026-09-29T14:11:00.000Z',
        },
      ],
    });
    await head();
    const [asked, said, tried] = texts('试过什么');
    expect(asked).toMatch(/^Claude：来问你合成：旧表没有人再读.*可以删掉合成的旧表吗？ 你答了「不行」。/);
    // The owner's words are text, never markup.
    expect(said).toMatch(/^你说过<b>先别动<\/b>/);
    expect(tried).toMatch(/^Home：重试失败投递成功，没有用，错误还在邮件 › 收件 · /);
  });

  it('says that nothing was tried yet', async () => {
    show({ state: 'new', history: [] });
    await head();
    expect(screen.getByRole('region', { name: '试过什么' })).toHaveTextContent('还没有动过手。');
    expect(screen.getByRole('region', { name: '经过' })).toHaveTextContent('还没有记录。');
  });

  it('lists the errors that follow from it, and names the one it follows from itself', async () => {
    const page = show({
      joined: [itemSummary({ name: 'opsItems/M-18', app: 'todofy', code: 'gemini_budget_80', handler: undefined })],
    });
    await head();
    const joined = within(screen.getByRole('region', { name: '等它一起好的' }));
    expect(joined.getByRole('link', { name: '邮件 › 摘要：模型预算超过 80%' })).toHaveAttribute('href', '#/items/M-18');
    page.unmount();
    show(
      {
        app: 'links',
        code: 'backup_stale',
        state: 'new',
        handler: undefined,
        cause: { app: 'mail-hero', code: 'inbound_silent', object: '' },
      },
      [itemSummary({ name: 'opsItems/M-16' })],
    );
    const top = await head();
    expect(top).toHaveTextContent('跟着邮件 › 收件的「新邮件没有进来」一起好');
    expect(within(top).getByRole('link', { name: '看那一件（M-16）→' })).toHaveAttribute('href', '#/items/M-16');
    expect(screen.queryByRole('region', { name: '等它一起好的' })).toBeNull();
  });

  it('says how one that is over ended', async () => {
    show({
      state: 'closed',
      active: false,
      report: report(),
      state_at: '2026-09-29T16:00:00.000Z',
      decisions: [],
      passkey_decisions: [],
    });
    const top = await head();
    expect(top).toHaveTextContent('Claude 修好了');
    expect(top).toHaveTextContent('出错的时候：');
    expect(top).toHaveTextContent('结束于');
    expect(texts('试过什么')).toEqual([expect.stringMatching(/^Claude：改好了，已经合入（改动 #42）/)]);
    expect(screen.queryByRole('button', { name: '关掉' })).toBeNull();
  });

  it('tells its history by who did what, once each, a refusal as a sentence, an unknown event with its code', async () => {
    show({
      history: [
        activity('answer', { via: 'home' }),
        activity('ask'),
        activity('take'),
        activity('fix_lock'),
        activity('run_result', { result: 'http_503' }),
        activity('retry_failed_deliveries', { op_title: '重试失败投递', result: 'queued' }),
        activity('run_op'),
        activity('note', { via: 'ops_owner', result: 'switch_off' }),
        activity('synthetic_event', { via: 'home' }),
      ],
    });
    await head();
    expect(texts('经过').map((text) => text?.replace(/^.*?\d\d:\d\d/, ''))).toEqual([
      '你：回答了问题',
      'Claude：来问你',
      'Claude：开始修',
      'Home：运行结束（HTTP 503）',
      'Home：重试失败投递（排队中）',
      '你（经助理）：留了一句话（经助理指挥是关闭的，助理不能做这个操作）',
      '你：其他记录（synthetic_event）',
    ]);
  });

  it('shows its evidence by name, a metric without one only folded away', async () => {
    show({
      evidence: {
        codes: ['inbound_silent'],
        metrics: { waiting_deliveries: 12, synthetic_new_metric: 4 },
        times: {},
        ids: {},
      },
    });
    await head();
    const evidence = screen.getByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('等待投递12');
    expect(evidence).not.toHaveTextContent('waiting_deliveries');
    const raw = within(evidence)
      .getByText(/^原始计数/)
      .closest('details') as HTMLElement;
    expect(raw).not.toHaveAttribute('open');
    expect(raw).toHaveTextContent('synthetic_new_metric4');
    // A reason the same as the error is not said twice.
    expect(evidence).not.toHaveTextContent('观察到的原因');
  });

  it('names the jobs that fail now in the title and why each one ended', async () => {
    show({
      app: 'fleet',
      code: 'workload_job_failed',
      state: 'new',
      evidence: {
        codes: [],
        metrics: { count: 2, job_sample_ingest_error: 1, job_sample_drill: 1, reason_model_unusable: 1 },
        times: { since: '2026-09-29T10:02:11.000Z', joined: '2026-09-29T11:00:00.000Z' },
        ids: {},
      },
    });
    const title = await screen.findByRole('heading', { level: 1, name: /sample/ });
    expect(title).toHaveTextContent(/（sample-drill、sample-ingest）$/);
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
    show({
      app: 'model-router',
      code: 'caller_spend_limit',
      evidence: {
        codes: [],
        metrics: { count: 2, caller_mailsort: 104, caller_private_jobs: 100 },
        times: {},
        ids: {},
      },
    });
    const evidence = await screen.findByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('到了上限的调用方邮件 › 分拣：用了上限的 104%');
    expect(evidence).toHaveTextContent('到了上限的调用方私有批量任务：用了上限的 100%');
    expect(evidence).not.toHaveTextContent('caller_');
  });

  it('names the callers of the Model Router over a premise of its budget, with how far over they were', async () => {
    show({
      app: 'model-router',
      code: 'budget_premise_broken',
      evidence: {
        codes: [],
        metrics: { calls_over_bound: 1, batches_over_reservation: 2, batch_private_jobs: 63, call_mailsort: 40 },
        times: { last_failure: '2026-10-01T08:00:00.000Z' },
        ids: {},
      },
    });
    const evidence = await screen.findByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('批量超过预留的私有批量任务：最贵的一次超出 63%');
    expect(evidence).toHaveTextContent('单次调用超过上限的邮件 › 分拣：最贵的一次超出 40%');
    expect(evidence).toHaveTextContent('超过预留的批量2');
    expect(evidence).toHaveTextContent('最近一次失败开始于');
    expect(evidence).not.toHaveTextContent(/batch_|call_|last_/);
  });

  it('names the providers whose model calls have no known end, and how old the oldest is', async () => {
    show({
      app: 'model-router',
      code: 'model_execution_unknown',
      evidence: {
        codes: [],
        metrics: { count: 4, oldest_minutes: 95, provider_codex: 3, provider_unknown: 1 },
        times: {},
        ids: {},
      },
    });
    const evidence = await screen.findByRole('region', { name: '证据' });
    expect(evidence).toHaveTextContent('没有结果的调用Codex：3 次');
    expect(evidence).toHaveTextContent('没有结果的调用不认识的模型：1 次');
    expect(evidence).toHaveTextContent('最早一次已过（分钟）95');
    expect(evidence).not.toHaveTextContent('provider_');
  });

  it("shows Home's own evidence by name: its condition's start as a time, a canary skip's reason as a reason", async () => {
    show({
      app: 'dashboard',
      code: 'canary_skipped',
      evidence: {
        codes: [],
        metrics: { no_endpoint: 1 },
        times: { since: '2026-09-29T10:02:11.000Z', synthetic_at: '2026-09-29T11:00:00.000Z' },
        ids: {},
      },
    });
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

  it("links an item of the account's to 用量, never to a page no app has", async () => {
    show({ app: 'cloudflare', code: 'workers_requests_anomaly' });
    expect(await screen.findByRole('link', { name: '在「用量」查看 →' })).toHaveAttribute('href', '#/usage');
    expect(screen.getAllByRole('link').filter((link) => link.getAttribute('href') === '#/apps/cloudflare')).toEqual([]);
  });

  it('says when there is no such item', async () => {
    serve({ ...healthy(), item: askedOpsItem() });
    renderApp('#/items/M-99');
    expect(await screen.findByRole('alert')).toHaveTextContent('找不到事项 M-99。');
  });
});
