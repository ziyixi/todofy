import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from './App';
import { mockApi } from './test/fixtures';
import { renderApp } from './test/harness';

test('keeps what was typed in 试运行 while another tab is open', async () => {
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#/playground');
  renderApp(<App api={mockApi()} />);
  await user.type(await screen.findByLabelText('输入'), 'Synthetic unsent input');
  window.location.hash = '#/requests';
  await screen.findByRole('link', { name: /synthetic-app/ });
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
  await user.click(await screen.findByRole('link', { name: /synthetic-app/ }));
  const detail = await screen.findByRole('dialog', { name: /synthetic-app/ });
  await waitFor(() => expect(within(detail).getByRole('button', { name: '复制到试运行' })).toBeEnabled());
  await user.click(within(detail).getByRole('button', { name: '复制到试运行' }));
  expect(await screen.findByLabelText('输入')).toHaveValue('Synthetic input');
  expect(screen.getByLabelText('Instructions 1')).toHaveValue('Synthetic instructions');
  expect(api.generate).not.toHaveBeenCalled();
  expect(screen.getByRole('link', { name: '试运行' })).toHaveAttribute('aria-current', 'page');
});

test('a window that was closed is not in the way of Back', async () => {
  const user = userEvent.setup();
  window.history.replaceState(null, '', '/#/playground');
  renderApp(<App api={mockApi()} />);
  await screen.findByLabelText('输入');
  window.location.hash = '#/overview';
  for (const each of ['预算检查', '分配模型']) {
    await user.click(await screen.findByRole('button', { name: new RegExp(each) }));
    await user.dblClick(within(await screen.findByRole('dialog')).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.location.hash).toBe('#/overview');
  }
  window.history.back();
  await waitFor(() => expect(window.location.hash).toBe('#/playground'));
});

test('a window opened by its own link closes onto its page, without an entry more', async () => {
  const user = userEvent.setup();
  window.history.pushState(null, '', '/#/overview/budget');
  renderApp(<App api={mockApi()} />);
  const { length } = window.history;
  await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: '关闭' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(window.location.hash).toBe('#/overview');
  expect(window.history.length).toBe(length);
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
