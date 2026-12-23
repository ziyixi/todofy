// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { SUITES } from '@ziyixi/ui-shell';
import { create, type MessageInitShape } from '@ziyixi/proto/protobuf';
import { ActiveAlert_Severity, ActiveAlertSchema } from '@ziyixi/proto/mailhero/ui/v2/settings_pb';
import { installFakeServer } from '../test/fakeServer';
import { overview, renderAt, settings } from '../test/fixtures';
import App from './App';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function open(active: MessageInitShape<typeof ActiveAlertSchema>[]) {
  installFakeServer({
    settings: settings(),
    overview: overview({ logicalBytes: 100, activeAlerts: active.map((alert) => create(ActiveAlertSchema, alert)) }),
  });
  // An unknown route keeps the test on the shell without page-specific API calls.
  renderAt(<App />, '/synthetic-missing-page');
}

/** The strip over every page (the toasts' region is a status too). */
const strip = () => document.querySelector('.alert-strip');
async function banner() {
  await waitFor(() => expect(strip()).not.toBeNull());
  return strip()!;
}

it('shows active warning and critical alerts in a status banner with the matching links', async () => {
  open([
    {
      code: 'endpoint_blocked',
      severity: ActiveAlert_Severity.CRITICAL,
      metrics: { waiting_deliveries: 2, current_blocked: 1, auto_recheck: 0 },
    },
    { code: 'policy_error', severity: ActiveAlert_Severity.WARNING, metrics: { count: 1 } },
    { code: 'synthetic_info', severity: ActiveAlert_Severity.INFO, metrics: {} },
  ]);
  const shown = await banner();
  expect(shown.getAttribute('role')).toBe('status');
  expect(shown.textContent).toContain('投递目标被阻断，自动投递已停止');
  expect(shown.textContent).toContain('有邮件因策略读取失败只归档、未转发');
  expect(shown.textContent).not.toContain('synthetic_info');
  expect(shown.className).toContain('critical');
  const links = Array.from(shown.querySelectorAll('a')).map((link) => link.getAttribute('href'));
  expect(links).toEqual(['/endpoints', '/settings']);
});

it('links a warning-only banner to settings without an endpoint link', async () => {
  open([{ code: 'delivery_failed', severity: ActiveAlert_Severity.WARNING, metrics: { count: 1 } }]);
  const shown = await banner();
  expect(shown.textContent).toContain('有投递已停止，需要处理');
  expect(shown.className).not.toContain('critical');
  expect(Array.from(shown.querySelectorAll('a')).map((link) => link.getAttribute('href'))).toEqual(['/settings']);
});

it('shows no banner when no alert needs attention', async () => {
  open([{ code: 'synthetic_info', severity: ActiveAlert_Severity.INFO, metrics: {} }]);
  await screen.findByText('已用 100 B');
  expect(strip()).toBeNull();
});

it('shows the receive address and the effective pause from the settings', async () => {
  installFakeServer({ settings: settings({ effectiveSendPaused: true }), overview: overview() });
  renderAt(<App />, '/synthetic-missing-page');
  expect(await screen.findByText('hero@example.test')).toBeTruthy();
  expect(screen.getByText('投递已暂停')).toBeTruthy();
});

it("puts the app switcher and the 邮件 suite's tabs in the shared app bar, and names the browser tab after the page", async () => {
  installFakeServer({ settings: settings(), overview: overview({ logicalBytes: 100 }) });
  renderAt(<App />, '/synthetic-missing-page');
  await screen.findByText('已用 100 B');
  expect(screen.getByRole('button', { name: '邮件，切换应用' })).toBeTruthy();
  // This app's pages are router paths; the suite's other apps open at their own address in this page's zone.
  const tabs = Array.from(screen.getByRole('navigation', { name: '邮件' }).querySelectorAll('a')).map((link) => [
    link.textContent,
    link.getAttribute('href'),
  ]);
  expect(tabs).toEqual([
    ['总览', 'https://sort.localhost/overview'],
    ['来信', '/inbox'],
    ['日报', 'https://todofy.localhost/digest'],
    ['投递', '/dashboard'],
    ['设置', 'https://sort.localhost/labels'],
  ]);
  expect(screen.queryByRole('navigation', { name: /的页面$/ })).toBeNull();
  expect(document.title).toBe('邮件');
});

it("shows the current tab's pages under the bar: 设置's across the suite, 投递's three here", async () => {
  installFakeServer({ settings: settings(), overview: overview({ logicalBytes: 100 }) });
  renderAt(<App />, '/settings');
  const all = await screen.findByRole('navigation', { name: '设置的页面' });
  expect(within(all).getByRole('link', { name: '收件设置' }).getAttribute('aria-current')).toBe('page');
  expect(within(all).getByRole('link', { name: '摘要设置' }).getAttribute('href')).toBe(
    'https://todofy.localhost/setup',
  );
  expect(document.title).toBe('收件设置 · 设置 · 邮件');
  cleanup();
  installFakeServer({ settings: settings(), overview: overview({ logicalBytes: 100 }) });
  renderAt(<App />, '/endpoints');
  const delivery = await screen.findByRole('navigation', { name: '投递的页面' });
  expect(
    Array.from(delivery.querySelectorAll('a')).map((link) => [link.textContent, link.getAttribute('aria-current')]),
  ).toEqual([
    ['概览', null],
    ['记录', null],
    ['Webhook 目标', 'page'],
  ]);
});

it('serves every page the 邮件 suite opens on this app', () => {
  const paths = SUITES.flatMap((suite) => suite.tabs.flatMap((tab) => [tab, ...tab.pages]))
    .filter((page) => page.app === 'mail-hero')
    .map((page) => page.path);
  expect(new Set(paths)).toEqual(new Set(['/inbox', '/dashboard', '/deliveries', '/endpoints', '/settings']));
  for (const path of paths) {
    installFakeServer({ settings: settings(), overview: overview() });
    renderAt(<App />, path);
    expect(screen.queryByRole('heading', { name: '找不到这个页面' }), path).toBeNull();
    cleanup();
  }
});
