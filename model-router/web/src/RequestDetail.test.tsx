import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import type { RequestRecord } from '@ziyixi/proto/modelrouter/inference/v1/console_wire';
import type { RouterApi } from './api';
import { RequestDetail } from './RequestDetail';
import { generation, mockApi, models, record, usage } from './test/fixtures';
import { deferred, renderApp } from './test/harness';

const detailOf = (name: string, api: RouterApi, onCopy = vi.fn()) => (
  <RequestDetail
    key={name}
    name={name}
    api={api}
    models={models}
    speeds={usage.speeds ?? []}
    onClose={vi.fn()}
    onCopy={onCopy}
  />
);

const show = (name: string) => screen.findByRole('button', { name });

test('another request replaces the one that is open, and nothing of it stays while the new one is read', async () => {
  const user = userEvent.setup();
  const pending = deferred<RequestRecord>();
  const api = mockApi({
    getRequest: vi.fn().mockResolvedValueOnce(record).mockReturnValueOnce(pending.promise),
  });
  const view = renderApp(detailOf(generation.name!, api));
  expect(await screen.findByText(/synthetic response/)).toBeInTheDocument();
  await user.click(await show('输入'));
  expect(screen.getByText('Synthetic input')).toBeInTheDocument();
  expect(screen.queryByText(/synthetic response/)).not.toBeInTheDocument();
  view.rerender(detailOf('requests/second-synthetic-id', api));
  expect(screen.getByText('正在读取此请求…')).toBeInTheDocument();
  expect(screen.queryByText('Synthetic input')).not.toBeInTheDocument();
  pending.resolve({ ...record, request: { ...record.request, input: 'Second synthetic input' } });
  await user.click(await show('输入'));
  expect(screen.getByText('Second synthetic input')).toBeInTheDocument();
});

test('says what it was and how it compares, and shows each of its texts alone', async () => {
  const user = userEvent.setup();
  const own = { ...record, app: 'todofy', feature: 'todofy.mail-summary', duration_ms: 5000 };
  renderApp(detailOf(generation.name!, mockApi({ getRequest: vi.fn().mockResolvedValue(own) })));
  expect(await screen.findByText('写一封邮件的摘要，用的是 Opus 5.5，花了 5.0 秒，成功。')).toBeInTheDocument();
  expect(screen.getByRole('dialog', { name: /^邮件 › 摘要，/ })).toBeInTheDocument();
  expect(screen.getByText('最近 7 天，95% 不超过')).toBeInTheDocument();
  expect(screen.getByText('读入，命中缓存')).toBeInTheDocument();
  await user.click(await show('指令'));
  expect(screen.getByText('Synthetic instructions')).toBeInTheDocument();
  await user.click(await show('选项'));
  expect(screen.getByText(/"cached_instructions": 1/)).toBeInTheDocument();
});

test('expired content is hidden even if an inconsistent response still contains bodies', async () => {
  const api = mockApi({
    getRequest: vi.fn().mockResolvedValue({
      ...record,
      content_available: false,
      request: { ...record.request, input: 'Hidden expired input' },
      generation: { ...generation, output: 'Hidden expired output' },
    }),
  });
  renderApp(detailOf(generation.name!, api));
  expect(await screen.findByText(/内容已到期或暂不可用/)).toBeInTheDocument();
  expect(screen.queryByText('Hidden expired input')).not.toBeInTheDocument();
  expect(screen.queryByText('Hidden expired output')).not.toBeInTheDocument();
  expect(screen.queryByText('Synthetic instructions')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: '复制到试运行' })).toBeDisabled();
  expect(screen.getByText('服务报告模型').nextElementSibling).toHaveTextContent('未提供');
});

test('a call whose texts are never kept says so instead of a time at which they went', async () => {
  const { content_expire_time: _, ...own } = { ...record, app: 'mailsort', content_available: false };
  renderApp(detailOf(generation.name!, mockApi({ getRequest: vi.fn().mockResolvedValue(own) })));
  expect(await screen.findByText('这个应用的读入和写出不留，只记用量。')).toBeInTheDocument();
  expect(screen.queryByText(/到期/)).toBeNull();
  expect(screen.getByText('耗时')).toBeInTheDocument();
});

test('an hour of calls has no time of its own, and a batch has', async () => {
  const hour = { ...record, app: 'private-app', call_count: 12, duration_ms: 2100 };
  const read = vi.fn().mockResolvedValueOnce(hour);
  read.mockResolvedValueOnce({ ...hour, batch: true, duration_ms: 3_600_000 });
  const api = mockApi({ getRequest: read });
  const view = renderApp(detailOf('requests/private-rollup-1797980400000-model-a-succeeded', api));
  expect(await screen.findByText(/这一小时 12 次/)).toBeInTheDocument();
  expect(screen.queryByText('耗时')).toBeNull();
  view.rerender(detailOf('requests/batch', api));
  expect(await screen.findByText(/一批 12 次/)).toBeInTheDocument();
  expect(screen.getByText('耗时').nextElementSibling).toHaveTextContent('3600.0 s');
});

test('copy uses private retained inputs and preserves generic configuration', async () => {
  const user = userEvent.setup();
  const onCopy = vi.fn();
  const api = mockApi();
  renderApp(detailOf(generation.name!, api, onCopy));
  const copy = await show('复制到试运行');
  await waitFor(() => expect(copy).toBeEnabled());
  await user.click(copy);
  expect(onCopy).toHaveBeenCalledWith({
    request: record.request,
    sourceRequest: '00000000-0000-4000-8000-000000000001',
  });
  expect(screen.getByText('synthetic-app，由身份认证确定')).toBeInTheDocument();
});

test('explains a historical unavailable failure while preserving its original error codes', async () => {
  const api = mockApi({
    getRequest: vi.fn().mockResolvedValue({
      ...record,
      state: 'failed',
      content_available: false,
      generation: {
        ...generation,
        output: '',
        error: { code: 14, reason: 'MODEL_UNAVAILABLE', message: 'The model execution did not complete.' },
      },
    }),
  });
  renderApp(detailOf(generation.name!, api));
  const failure = await screen.findByRole('alert');
  expect(failure).toHaveTextContent('模型调用失败；此错误未细分具体原因。');
  expect(failure).toHaveTextContent('MODEL_UNAVAILABLE');
  expect(failure).toHaveTextContent('错误码 14');
  expect(failure).toHaveTextContent('The model execution did not complete.');
  expect(failure).not.toHaveTextContent('正忙');
});

test('a detail fetch failure can be retried without losing the selected request identity', async () => {
  const user = userEvent.setup();
  const api = mockApi({
    getRequest: vi.fn().mockRejectedValueOnce(new Error('Synthetic read failure')).mockResolvedValueOnce(record),
  });
  renderApp(detailOf(generation.name!, api));
  expect(await screen.findByRole('alert')).toHaveTextContent('Synthetic read failure');
  await user.click(screen.getByRole('button', { name: '重新读取' }));
  expect(await screen.findByText('00000000-0000-4000-8000-000000000001')).toBeInTheDocument();
});

test('renders estimated_quota_units and handles CodeBlock clipboard copy success and failure', async () => {
  const user = userEvent.setup();
  const api = mockApi({
    getRequest: vi.fn().mockResolvedValue({
      ...record,
      generation: {
        ...generation,
        usage: {
          available: false,
          billing_kind: 'platform_quota',
          estimated_quota_units: 1.075,
        },
      },
    }),
  });
  renderApp(detailOf(generation.name!, api));
  expect(await screen.findByText('平台配额估算')).toBeInTheDocument();
  expect(screen.getByText('平台配额估算').nextElementSibling).toHaveTextContent('1.075');

  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('clipboard blocked'));
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  await user.click(await show('输入'));
  const copyInputButton = screen.getByRole('button', { name: '复制输入' });
  await user.click(copyInputButton);
  expect(writeText).toHaveBeenCalledWith('Synthetic input');
  expect(screen.queryByText('无法复制，请选择文本后复制。')).not.toBeInTheDocument();

  await user.click(copyInputButton);
  expect(await screen.findByText('无法复制，请选择文本后复制。')).toBeInTheDocument();
});

test('says that the cost of a call without usage is a reserved estimate', async () => {
  const api = mockApi({
    getRequest: vi.fn().mockResolvedValue({
      ...record,
      state: 'cancelled',
      generation: { ...generation, usage: { billing_kind: 'api', estimated_cost_microusd: 60130 } },
    }),
  });
  renderApp(detailOf(generation.name!, api));
  expect(await screen.findByText(/费用是按预留上限的估算，不是实际用量/)).toBeInTheDocument();
  expect(screen.getByText('US$0.060130 API 估算')).toBeInTheDocument();
});
