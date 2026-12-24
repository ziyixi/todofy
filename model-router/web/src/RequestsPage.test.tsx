import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { chooseOption } from '@ziyixi/ui-kit/testing';
import { App } from './App';
import { detail, mockApi, summary, usage } from './test/fixtures';
import { deferred, renderApp } from './test/harness';

const NOW = new Date(2026, 9, 26, 12);
const day = (date: number) => new Date(2026, 9, date).getTime();

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  window.history.replaceState(null, '', '/#/requests');
});
afterEach(() => vi.useRealTimers());

const show = (api = mockApi()) => ({ api, ...renderApp(<App api={api} />) });
const facts = async () => (await screen.findByText('这段时间')).closest('p, div, dl')?.textContent;

test('reads the ninety days that are kept in this browser’s days, and lists the last week', async () => {
  const { api } = show();
  expect(await facts()).toContain('64 次');
  const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
  expect(api.getUsage).toHaveBeenCalledWith(90, timeZone);
  const time = { from: day(20), to: day(27) };
  expect(api.getUsageDetail).toHaveBeenCalledWith(time);
  expect(api.listRequests).toHaveBeenCalledWith({ ...time, app: '', model: '', state: '' }, '');
  const why = within(screen.getByRole('region', { name: '为什么没有成功' }));
  expect(why.getByText('模型调用未在限定时间内完成')).toBeInTheDocument();
  expect(await screen.findByRole('link', { name: /synthetic-app/ })).toHaveAttribute(
    'href',
    '#/requests/00000000-0000-4000-8000-000000000001',
  );
});

test('a filter counts at once in the chart, the reasons and the list, and all are cleared together', async () => {
  const user = userEvent.setup();
  const { api } = show();
  await chooseOption(user, await screen.findByRole('button', { name: /^应用：/ }), '邮件 › 摘要');
  await chooseOption(user, screen.getByRole('button', { name: /^结果：/ }), '没有成功');
  await waitFor(() =>
    expect(api.listRequests).toHaveBeenLastCalledWith(
      expect.objectContaining({ app: 'todofy', model: '', state: 'unsuccessful' }),
      '',
    ),
  );
  expect(api.getUsageDetail).toHaveBeenLastCalledWith(expect.objectContaining({ app: 'todofy' }));
  expect(await facts()).toContain('20 次');
  await user.click(screen.getByRole('button', { name: '清除筛选' }));
  expect(await facts()).toContain('64 次');
  expect(screen.queryByRole('button', { name: '清除筛选' })).not.toBeInTheDocument();
});

test('a day or less is read by the hour, and a longer time than a month is explained for its last month', async () => {
  const user = userEvent.setup();
  const hour = { ...usage.buckets?.[0], time: new Date(2026, 9, 26, 9).toISOString(), request_count: 5 };
  const { api } = show(
    mockApi({ getUsageDetail: vi.fn().mockResolvedValue({ ...detail, failures: [], buckets: [hour] }) }),
  );
  await user.click(await screen.findByRole('button', { name: '24 小时' }));
  expect(await screen.findByRole('region', { name: '每小时多少次调用' })).toBeInTheDocument();
  await waitFor(async () => expect(await facts()).toContain('5 次'));
  expect(screen.getByText('这段时间都成功了。')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '90 天' }));
  await waitFor(() =>
    expect(api.getUsageDetail).toHaveBeenLastCalledWith({ from: day(27) - 31 * 86_400_000, to: day(27) }),
  );
  expect(await screen.findAllByText('只算最近 31 天')).toHaveLength(2);
});

test('a time that only its hours can tell is not called empty while they are read, or when they cannot be', async () => {
  const user = userEvent.setup();
  const hours = deferred<typeof detail>();
  const getUsageDetail = vi.fn().mockResolvedValueOnce(detail).mockReturnValueOnce(hours.promise);
  show(mockApi({ getUsageDetail }));
  expect(await facts()).toContain('64 次');
  await user.click(screen.getByRole('button', { name: '24 小时' }));
  expect(screen.getByText('正在读取这段时间…')).toBeInTheDocument();
  expect(screen.queryByText('这段时间')).toBeNull();
  hours.reject(new Error('Synthetic hours failure'));
  expect(await screen.findByText('Synthetic hours failure')).toBeInTheDocument();
  expect(screen.queryByText('正在读取这段时间…')).toBeNull();
  expect(screen.queryByText('这段时间')).toBeNull();
});

test('an hour range without a call says so, and one whole day needs no hours', async () => {
  window.history.replaceState(null, '', '/#/requests?range=24h');
  const view = show(mockApi({ getUsageDetail: vi.fn().mockResolvedValue({}) }));
  expect(await facts()).toContain('0 次');
  view.unmount();
  window.history.replaceState(null, '', '/#/requests?range=2026-10-26_2026-10-26');
  const buckets = usage.buckets?.map((bucket) => ({ ...bucket, time: new Date(day(26)).toISOString() }));
  const getUsageDetail = vi.fn().mockRejectedValue(new Error('Synthetic hours failure'));
  show(mockApi({ getUsageDetail, getUsage: vi.fn().mockResolvedValue({ ...usage, buckets }) }));
  expect(await facts()).toContain('64 次');
});

test('what was chosen is in the address, so a reload and a link keep it', async () => {
  const user = userEvent.setup();
  const { api, unmount } = show();
  await chooseOption(user, await screen.findByRole('button', { name: /^应用：/ }), '邮件 › 摘要');
  await chooseOption(user, screen.getByRole('button', { name: /^结果：/ }), '没有成功');
  await user.click(screen.getByRole('button', { name: '30 天' }));
  expect(window.location.hash).toBe('#/requests?range=30d&app=todofy&state=unsuccessful');
  await user.click(await screen.findByRole('link', { name: /synthetic-app/ }));
  await screen.findByRole('dialog');
  expect(window.location.hash).toMatch(/^#\/requests\/[\w-]+\?range=30d&app=todofy&state=unsuccessful$/);
  unmount();
  show(api);
  await user.click(await screen.findByRole('button', { name: '关闭' }));
  await waitFor(() => expect(window.location.hash).toBe('#/requests?range=30d&app=todofy&state=unsuccessful'));
  expect(screen.getByRole('button', { name: '30 天' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: /^应用：邮件 › 摘要/ })).toBeInTheDocument();
  // The app's bar links to the page without a choice.
  window.location.hash = '#/overview';
  await waitFor(() => expect(screen.queryByRole('button', { name: /^应用：/ })).toBeNull());
  window.location.hash = '#/requests';
  expect(await screen.findByRole('button', { name: /^应用：邮件 › 摘要/ })).toBeInTheDocument();
  expect(window.location.hash).toBe('#/requests?range=30d&app=todofy&state=unsuccessful');
});

test('a failed refresh keeps what was read, and what is read again shows it', async () => {
  const user = userEvent.setup();
  const { api } = show();
  const row = () => screen.findByRole('link', { name: /synthetic-app/ });
  const list = (await row()).closest('.kept');
  expect(list).toHaveAttribute('aria-busy', 'false');
  const slow = deferred<never>();
  for (const read of [api.getUsage, api.getUsageDetail, api.listRequests])
    vi.mocked(read).mockReturnValue(slow.promise);
  vi.setSystemTime(new Date(2026, 9, 26, 12, 1));
  await user.click(screen.getByRole('button', { name: '刷新数据' }));
  await waitFor(() => expect(list).toHaveAttribute('aria-busy', 'true'));
  slow.reject(new Error('Synthetic refresh failure'));
  expect((await screen.findAllByText('Synthetic refresh failure')).length).toBeGreaterThan(0);
  expect(await row()).toBeInTheDocument();
  expect(await facts()).toContain('64 次');
  expect(list).toHaveAttribute('aria-busy', 'false');
});

test('older requests come under the ones that are read', async () => {
  const user = userEvent.setup();
  const older = { ...summary, app: 'mailsort', generation: { ...summary.generation, name: 'requests/older' } };
  const listRequests = vi
    .fn()
    .mockResolvedValueOnce({ requests: [summary], next_page_token: 'synthetic-next' })
    .mockResolvedValueOnce({ requests: [older] });
  show(mockApi({ listRequests }));
  await user.click(await screen.findByRole('button', { name: '再看 30 条' }));
  const list = within(screen.getByRole('group', { name: '每一次请求' }));
  expect(await list.findByRole('link', { name: /邮件 › 分拣/ })).toBeInTheDocument();
  expect(list.getAllByRole('link')).toHaveLength(2);
  expect(listRequests).toHaveBeenLastCalledWith(expect.anything(), 'synthetic-next');
  expect(screen.queryByRole('button', { name: '再看 30 条' })).not.toBeInTheDocument();
});

test('says so when nothing fits and when the list cannot be read', async () => {
  const user = userEvent.setup();
  const listRequests = vi
    .fn()
    .mockRejectedValueOnce(new Error('Synthetic list failure'))
    .mockResolvedValueOnce({ requests: [] });
  show(mockApi({ listRequests }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic list failure');
  await user.click(screen.getByRole('button', { name: '重新读取' }));
  expect(await screen.findByText('这段时间里没有这样的请求。')).toBeInTheDocument();
});
