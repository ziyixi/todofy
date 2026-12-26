import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, vi } from 'vitest';
import type { UsageSummary } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import { Overview } from './Overview';
import { detail, mockApi, models, usage } from './test/fixtures';
import { renderApp } from './test/harness';

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-10-26T12:00:00Z'), toFake: ['Date'] });
  window.history.replaceState(null, '', '/#/overview');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const show = (api = mockApi()) => ({ api, ...renderApp(<Overview api={api} models={models} />) });
const answering = (changes: Partial<UsageSummary>) =>
  mockApi({ getUsage: vi.fn().mockResolvedValue({ ...usage, ...changes }) });

test('asks for a refresh if an earlier release did not return the budget window', async () => {
  show(answering({ cycle_end_time: '' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('未收到预算周期');
  expect(screen.queryByText('本期预算')).toBeNull();
});

test('the first screen adds up the cycle and keeps subscription calls out of the money', async () => {
  const { api } = show();
  const spend = within(await screen.findByRole('region', { name: '本期费用花在哪' }));
  expect(api.getUsage).toHaveBeenCalledWith(31);
  expect(spend.getByText('$14.0', { selector: 'b' })).toBeInTheDocument();
  expect(spend.getByText('上限 $62.0')).toBeInTheDocument();
  expect(spend.getByRole('button', { name: /邮件 › 摘要.*\$5\.0/ })).toBeInTheDocument();
  expect(spend.getByRole('button', { name: /每日简报.*订阅/ })).toBeInTheDocument();
  expect(spend.getByRole('button', { name: /试运行.*\$0/ })).toBeInTheDocument();
  expect(screen.getByText('64 次')).toBeInTheDocument();
  expect(screen.getByText('4 次，不另外付费')).toBeInTheDocument();
});

test('a caller whose limit counts only a part of the cycle says how much of it', async () => {
  const budget = { key: 'todofy', cap_microusd: 10_000_000 };
  show(answering({ caller_budgets: [{ ...budget, estimated_cost_microusd: 1_300_000 }] }));
  const spend = within(await screen.findByRole('region', { name: '本期费用花在哪' }));
  expect(spend.getByRole('button', { name: /邮件 › 摘要.*\$5\.0.*计入 \$1\.3 \/ \$10\.0/ })).toBeInTheDocument();
});

test('the same charts split by model', async () => {
  const user = userEvent.setup();
  show();
  await user.click(await screen.findByRole('button', { name: '按模型' }));
  const spend = within(screen.getByRole('region', { name: '本期费用花在哪' }));
  expect(spend.getByRole('button', { name: /Opus 5\.5.*\$14\.0/ })).toBeInTheDocument();
  expect(spend.getByRole('button', { name: /Sol 6\.1（订阅）.*订阅/ })).toBeInTheDocument();
});

test('a step says what stands in the way, by name', async () => {
  show(
    answering({
      caller_budgets: [{ key: 'todofy', cap_microusd: 5_000_000, estimated_cost_microusd: 5_300_000 }],
      total_cap_microusd: 620_000_000,
    }),
  );
  expect(await screen.findByRole('button', { name: /预算检查.*邮件 › 摘要到上限/ })).toHaveAttribute(
    'data-state',
    'danger',
  );
  expect(screen.getByRole('button', { name: /分配模型.*4 个可用，1 个没接上/ })).toHaveAttribute('data-state', 'warn');
  expect(screen.getByRole('link', { name: /记账/ })).toHaveAttribute('href', '#/requests');
});

test('the budget window begins with the limits that are used up, and says so', async () => {
  window.history.replaceState(null, '', '/#/overview/budget');
  const full = { cap_microusd: 5_000_000, estimated_cost_microusd: 5_000_000 };
  show(
    answering({
      caller_budgets: [{ key: 'console', cap_microusd: 2_000_000, estimated_cost_microusd: 100_000 }].concat(
        ['private-jobs', 'todofy'].map((key) => ({ key, ...full })),
      ),
      total_cap_microusd: 14_000_000,
    }),
  );
  const limits = within(await screen.findByRole('dialog', { name: '预算' }));
  const callers = limits.getAllByRole('button', { name: /上限/ }).map((bar) => bar.textContent);
  expect(callers).toEqual([
    expect.stringMatching(/私有批量任务.*到上限 \$5\.0/),
    expect.stringMatching(/邮件 › 摘要.*到上限 \$5\.0/),
    expect.stringMatching(/试运行(?!.*到上限).*上限 \$2\.0/),
  ]);
  expect(limits.getByText(/本期 \$14\.0，到了上限 \$14\.0/)).toBeInTheDocument();
});

test.each([
  ['with calls', usage.buckets, /调用.*今天（UTC） 54 次/],
  ['without one', [], /调用.*今天（UTC）还没有/],
])('in the evening west of UTC the day of the budget %s is named', async (_, buckets, words) => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  vi.setSystemTime(new Date('2026-10-26T01:00:00Z'));
  show(answering({ buckets }));
  expect(await screen.findByRole('button', { name: words })).toBeInTheDocument();
});

test('an unread budget is unknown, and calls written before they were counted are a lower bound', async () => {
  show(
    answering({
      caller_budgets: [{ key: 'todofy', cap_microusd: 5_000_000 }],
      provider_budgets: [],
      buckets: usage.buckets?.map((bucket) => ({ ...bucket, count_partial: bucket.app === 'private-jobs' })),
    }),
  );
  expect(await screen.findByRole('button', { name: /预算检查.*没读到/ })).toHaveAttribute('data-state', 'unknown');
  expect(screen.getByText('至少 64 次')).toBeInTheDocument();
});

test('an application opens in one window whose picks change it, and closing leaves the page', async () => {
  const user = userEvent.setup();
  const { api } = show();
  const spend = within(await screen.findByRole('region', { name: '本期费用花在哪' }));
  await user.click(spend.getByRole('button', { name: /邮件 › 摘要/ }));
  const app = within(await screen.findByRole('dialog', { name: '邮件 › 摘要' }));
  expect(window.location.hash).toBe('#/overview/app/todofy');
  expect(api.getUsageDetail).toHaveBeenCalledWith({
    app: 'todofy',
    from: Date.parse('2026-09-26T00:00:00Z'),
    to: Date.parse('2026-10-27T00:00:00Z'),
  });
  expect(app.getByText(/计入上限 \$5\.0 \/ \$10\.0/)).toBeInTheDocument();
  expect(await app.findByRole('link', { name: /邮件 › 摘要 · Opus 5\.5/ })).toHaveAttribute(
    'href',
    `#/${detail.costliest?.[0]?.generation?.name ?? ''}`,
  );
  expect(app.getByText('模型调用未在限定时间内完成')).toBeInTheDocument();
  expect(app.getByRole('heading', { name: '用来做什么' })).toBeInTheDocument();
  expect(app.getByText('写一封邮件的摘要')).toBeInTheDocument();
  expect(app.getByText('没写用途')).toBeInTheDocument();
  await user.click(app.getByRole('button', { name: /Opus 5\.5/ }));
  expect(await screen.findByRole('dialog', { name: 'Opus 5.5' })).toBeInTheDocument();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.hash).toBe('#/overview');
});

test('an address opens its day, by the hour', async () => {
  window.history.replaceState(null, '', '/#/overview/day/2026-10-26');
  const { api } = show();
  const day = within(await screen.findByRole('dialog', { name: '10/26 的调用' }));
  expect(day.getByText(/54 次，失败 2 次，费用 \$11\.0/)).toBeInTheDocument();
  expect(api.getUsageDetail).toHaveBeenCalledWith({
    from: Date.parse('2026-10-26T00:00:00Z'),
    to: Date.parse('2026-10-27T00:00:00Z'),
  });
  expect(await day.findByRole('heading', { name: '最贵的请求' })).toBeInTheDocument();
});

test.each([
  [
    'speed/todofy',
    '邮件 › 摘要的快慢和失败',
    /最近 7 天 20 次，失败 2 次（10%）.*1\.1 秒.*4\.2 秒.*。下面是最近 31 天的。/,
  ],
  ['speed', '快慢和失败', /其中批量 40 次/],
  ['calls', '调用次数', /本期 64 次/],
  ['budget', '预算', /上限 \$62\.0。还剩 29 天/],
  ['models', '模型', /接上了只说明有凭据/],
  ['model/%40cf%2Fbaai%2Fbge-m3', 'BGE-M3', /最近 31 天没有调用/],
])('the address %s opens its detail', async (path, title, words) => {
  window.history.replaceState(null, '', `/#/overview/${path}`);
  show();
  expect(within(await screen.findByRole('dialog', { name: title })).getByText(words)).toBeInTheDocument();
});

test.each(['day/yesterday', 'app/%E0%A4', 'nothing'])('the address %s opens nothing', async (path) => {
  window.history.replaceState(null, '', `/#/overview/${path}`);
  show();
  expect(await screen.findByRole('region', { name: '每天的费用' })).toBeInTheDocument();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('a catalogue that could not be read is not called fine', async () => {
  renderApp(<Overview api={mockApi()} models={[]} />);
  expect(await screen.findByRole('button', { name: /分配模型.*还没读到/ })).toHaveAttribute('data-state', 'unknown');
});

test('a detail that cannot be read says so and keeps what the page already knew', async () => {
  window.history.replaceState(null, '', '/#/overview/app/todofy');
  show(mockApi({ getUsageDetail: vi.fn().mockRejectedValue(new Error('读取失败')) }));
  const app = within(await screen.findByRole('dialog', { name: '邮件 › 摘要' }));
  expect(await app.findByRole('alert')).toHaveTextContent('读取失败');
  expect(app.getByRole('heading', { name: '每天的费用' })).toBeInTheDocument();
});
