/** 设置's card of Claude's month (views/budget.ts) against the fake API: its usage, its waits, and what is not known. */
import { mountApp, type Host } from './app.ts';
import { FakeServer, NOW, settle } from './test/fakeServer.ts';
import {
  ClassificationProvider,
  ClassifierStatusSchema,
  ClaudeBudgetSchema,
} from '@ziyixi/proto/mailsort/ui/v2/status_pb';
import { create } from '@ziyixi/proto/protobuf';
import { timestampFromMs } from '@ziyixi/proto/protobuf/wkt';

const host: Host = { now: () => NOW, confirm: () => Promise.resolve(true) };

async function open(server: FakeServer, path: string): Promise<HTMLElement> {
  server.install();
  window.history.replaceState(null, '', path);
  const root = document.createElement('div');
  document.body.append(root);
  await mountApp(root, host);
  await settle();
  return root;
}

describe('the Claude budget', () => {
  it('shows recorded monthly usage, nominal cost and the next batch without claiming the workspace balance', async () => {
    const s = new FakeServer();
    s.status = {
      claudeBudget: create(ClaudeBudgetSchema, {
        model: 'claude-opus-5-5',
        effort: 'medium',
        month: '2026-10',
        limitUsd: 20,
        spentUsd: 3.514105,
        inputTokens: 125000,
        cacheReadTokens: 100000,
        cacheWriteTokens: 5000,
        outputTokens: 16000,
        thinkingTokens: 5000,
        nextBatchTime: timestampFromMs(NOW + 3_600_000),
        lastRequestTime: timestampFromMs(NOW - 600_000),
      }),
    };
    const root = await open(s, '/settings');
    expect(root.textContent).toContain('本月 Claude API 合计，包含本月使用的所有 Claude 模型。提示词可在设置中编辑。');
    expect(root.textContent).toContain('本月费用 US$ 3.51 / 配置月上限 US$ 20.00');
    expect(root.textContent).toContain(
      '本应用记录的 API 用量：输入总计（含缓存）125000 token · 输出（含思考）16000 token · 思考明细 5000 token',
    );
    expect(root.textContent).toContain('缓存读取 100000 token · 缓存写入 5000 token，均已计入输入总计');
    expect(root.textContent).toContain('本应用不请求提示缓存');
    expect(root.textContent).toContain('不含赠金、折扣或本应用以外的调用');
    expect(root.textContent).toContain('下批判断最早在 1 小时后');
    expect(root.querySelector('.status-line')?.textContent).toContain('下次 Gmail 维护 5 分钟后');
    expect(s.calls.filter((call) => call.path === '/api/v2/serviceStatus')).toHaveLength(1);
  });

  it('does not call a time that has passed the next batch', async () => {
    const s = new FakeServer();
    s.status = {
      claudeBudget: create(ClaudeBudgetSchema, {
        model: 'claude-opus-5-5',
        month: '2026-10',
        limitUsd: 20,
        nextBatchTime: timestampFromMs(NOW - 19 * 60_000),
      }),
    };
    const root = await open(s, '/settings');
    const card = [...root.querySelectorAll('section')].find(
      (node) => node.querySelector('h2')?.textContent === 'Claude 模型与用量',
    );
    expect(card?.textContent).toContain('现在有新邮件就会判断。');
    expect(card?.textContent).not.toContain('19 分钟前');
  });

  it.each([
    { spentUsd: 20, providerLimitReached: false, lastErrorCode: '', message: '本月模型预算已用完' },
    {
      spentUsd: 3,
      providerLimitReached: true,
      lastErrorCode: 'claude_spend_limit',
      message: 'Anthropic 工作区已达到消费上限',
    },
    {
      spentUsd: 3,
      providerLimitReached: false,
      lastErrorCode: 'claude_bad_json',
      message: 'Claude 返回格式无效，本次没有生成分级',
    },
  ])('shows a genuine budget wait or failed attempt: $message', async ({ message, ...fields }) => {
    const s = new FakeServer();
    s.status = {
      claudeBudget: create(ClaudeBudgetSchema, {
        model: 'claude-opus-5-5',
        effort: 'medium',
        month: '2026-10',
        limitUsd: 20,
        ...fields,
      }),
    };
    const root = await open(s, '/settings');
    expect(root.textContent).toContain(message);
    expect(root.textContent).toContain('思考明细未提供');
    expect(root.textContent).not.toContain('思考明细 0 token');
    expect(root.textContent).not.toContain('已过 70%');
  });

  it('does not invent zero usage or a cap when an older response omits the budget', async () => {
    const s = new FakeServer();
    s.status = { claudeBudget: undefined };
    const root = await open(s, '/settings');
    expect(root.textContent).toContain('Claude 用量未提供，请刷新或等待服务更新');
    expect(root.textContent).not.toContain('US$ 0.00');
    expect(root.textContent).not.toContain('US$ 20.00');
    expect(root.textContent).not.toContain('缓存读取');
    expect(root.querySelector('[role="meter"]')).toBeNull();
  });

  it('shows zero cache usage for legacy uncached records without claiming savings', async () => {
    const root = await open(new FakeServer(), '/settings');
    expect(root.textContent).toContain('输入总计（含缓存）24000 token');
    expect(root.textContent).toContain('缓存读取 0 token · 缓存写入 0 token');
    expect(root.textContent).toContain('本应用不请求提示缓存');
    expect(root.textContent).not.toContain('节省');
  });

  it('keeps Claude history while Codex is selected and shows no Codex ledger of its own', async () => {
    const s = new FakeServer();
    s.status = {
      classifier: create(ClassifierStatusSchema, {
        provider: ClassificationProvider.CODEX,
        model: 'gpt-6.1-sol',
        effort: 'medium',
      }),
    };
    const root = await open(s, '/settings');
    expect(root.textContent).toContain('Claude 历史用量（当前未使用）');
    expect(root.textContent).toContain('其用量见 Model Router 控制台');
    expect(root.textContent).not.toContain('Codex 用量');
    expect(s.calls.filter((call) => call.path === '/api/v2/serviceStatus')).toHaveLength(1);
  });
});
