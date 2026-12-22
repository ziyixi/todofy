import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { vi } from 'vitest';
import { App } from './App';
import { mockApi, summary } from './test/fixtures';
import { renderApp } from './test/harness';
import { chooseOption } from '@ziyixi/ui-kit/testing';

test('request pagination and filters switch dropdowns, use bounded API calls, and reset to defaults', async () => {
  const user = userEvent.setup();
  const listRequests = vi.fn().mockResolvedValue({ requests: [summary], next_page_token: 'next-synthetic-token' });
  const api = mockApi({ listRequests });
  window.history.replaceState(null, '', '/#/requests');
  renderApp(<App api={api} />);
  await screen.findByRole('button', { name: /synthetic-app/ });
  expect(screen.queryByRole('button', { name: '重置筛选' })).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '下一页' }));
  await waitFor(() => expect(listRequests).toHaveBeenLastCalledWith(expect.any(Object), 'next-synthetic-token'));
  expect(screen.getByText('第 2 页')).toBeInTheDocument();
  await chooseOption(user, screen.getByLabelText('时间'), /30/);
  await user.type(screen.getByLabelText('应用'), '  other-synthetic-app  ');
  await chooseOption(user, screen.getByLabelText('模型'), /claude-opus-5-5/);
  await chooseOption(user, screen.getByLabelText('状态'), '失败');
  await user.click(screen.getByRole('button', { name: '应用筛选' }));
  await waitFor(() =>
    expect(listRequests).toHaveBeenLastCalledWith(
      expect.objectContaining({
        days: 30,
        app: 'other-synthetic-app',
        model: 'claude-opus-5-5',
        state: 'failed',
      }),
      '',
    ),
  );
  expect(screen.getByText('第 1 页')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '上一页' })).toBeDisabled();

  const resetButton = screen.getByRole('button', { name: '重置筛选' });
  await user.click(resetButton);
  await waitFor(() =>
    expect(listRequests).toHaveBeenLastCalledWith(
      expect.objectContaining({
        days: 7,
        app: '',
        model: '',
        state: '',
      }),
      '',
    ),
  );
  expect(screen.getByLabelText('时间')).toHaveTextContent(/7/);
  expect(screen.getByLabelText('应用')).toHaveValue('');
  expect(screen.getByLabelText('模型')).toHaveTextContent('全部模型');
  expect(screen.getByLabelText('状态')).toHaveTextContent('全部状态');
  expect(screen.queryByRole('button', { name: '重置筛选' })).not.toBeInTheDocument();
});

test('keeps what was typed in 试运行 while another tab is open', async () => {
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#/playground');
  renderApp(<App api={mockApi()} />);
  await user.type(await screen.findByLabelText('输入'), 'Synthetic unsent input');
  window.location.hash = '#/requests';
  await screen.findByRole('button', { name: /synthetic-app/ });
  expect(screen.getByLabelText('输入')).not.toBeVisible();
  window.location.hash = '#/playground';
  await waitFor(() => expect(screen.getByLabelText('输入')).toBeVisible());
  expect(screen.getByLabelText('输入')).toHaveValue('Synthetic unsent input');
});

test('opens a private request then copies it into 试运行 without submitting it', async () => {
  const user = userEvent.setup();
  const api = mockApi();
  window.history.replaceState(null, '', '/#/requests');
  renderApp(<App api={api} />);
  await user.click(await screen.findByRole('button', { name: /synthetic-app/ }));
  const detail = await screen.findByRole('complementary', { name: '请求详情' });
  await waitFor(() => expect(within(detail).getByRole('button', { name: '复制到试运行' })).toBeEnabled());
  await user.click(within(detail).getByRole('button', { name: '复制到试运行' }));
  expect(await screen.findByLabelText('输入')).toHaveValue('Synthetic input');
  expect(screen.getByLabelText('Instructions 1')).toHaveValue('Synthetic instructions');
  expect(api.generate).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: '试运行' })).toHaveAttribute('aria-current', 'page');
});

test('skip link focuses the current main content and keeps the selected tab', async () => {
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#/playground');
  renderApp(<App api={mockApi()} />);
  await user.tab();
  expect(screen.getByRole('link', { name: '跳到主要内容' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(screen.getByRole('main')).toHaveFocus();
  expect(window.location.hash).toBe('#/playground');
});
