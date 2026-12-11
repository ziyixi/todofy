// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, screen, within } from '@testing-library/react';
import { MAIL_SUITE } from '@ziyixi/ui-shell';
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
  const banner = await screen.findByRole('status');
  expect(banner.textContent).toContain('投递目标被阻断，自动投递已停止');
  expect(banner.textContent).toContain('有邮件因策略读取失败只归档、未转发');
  expect(banner.textContent).not.toContain('synthetic_info');
  expect(banner.className).toContain('critical');
  const links = Array.from(banner.querySelectorAll('a')).map((link) => link.getAttribute('href'));
  expect(links).toEqual(['/endpoints', '/settings']);
});

it('links a warning-only banner to settings without an endpoint link', async () => {
  open([{ code: 'delivery_failed', severity: ActiveAlert_Severity.WARNING, metrics: { count: 1 } }]);
  const banner = await screen.findByRole('status');
  expect(banner.textContent).toContain('有投递已停止，需要处理');
  expect(banner.className).not.toContain('critical');
  expect(Array.from(banner.querySelectorAll('a')).map((link) => link.getAttribute('href'))).toEqual(['/settings']);
});

it('shows no banner when no alert needs attention', async () => {
  open([{ code: 'synthetic_info', severity: ActiveAlert_Severity.INFO, metrics: {} }]);
  await screen.findByText('已用 100 B');
  expect(screen.queryByRole('status')).toBeNull();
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
  expect(screen.getByRole('button', { name: '邮件 › 收件，切换应用' })).toBeTruthy();
  // This app's pages are router paths; the suite's other apps open at their own address in this page's zone.
  const tabs = Array.from(screen.getByRole('navigation', { name: '主导航' }).querySelectorAll('a')).map((link) => [
    link.textContent,
    link.getAttribute('href'),
  ]);
  expect(tabs).toEqual([
    ['收件箱', '/inbox'],
    ['摘要', 'https://todofy.localhost/attention'],
    ['日报', 'https://todofy.localhost/digest'],
    ['分拣', 'https://sort.localhost/overview'],
    ['投递', '/dashboard'],
    ['运行', '/settings'],
  ]);
  expect(screen.queryByRole('navigation', { name: /的页面$/ })).toBeNull();
  expect(document.title).toBe('邮件 › 收件');
});

it("shows the current tab's pages under the bar: 投递's three here, 运行's across the suite", async () => {
  installFakeServer({ settings: settings(), overview: overview({ logicalBytes: 100 }) });
  renderAt(<App />, '/settings');
  const run = await screen.findByRole('navigation', { name: '运行的页面' });
  expect(
    within(screen.getByRole('navigation', { name: '主导航' }))
      .getByRole('link', { name: '运行' })
      .getAttribute('aria-current'),
  ).toBe('page');
  expect(
    Array.from(run.querySelectorAll('a')).map((link) => [
      link.textContent,
      link.getAttribute('href'),
      link.getAttribute('aria-current'),
    ]),
  ).toEqual([
    ['摘要健康', 'https://todofy.localhost/health', null],
    ['模型预算', 'https://todofy.localhost/budget', null],
    ['摘要设置', 'https://todofy.localhost/setup', null],
    ['收件设置', '/settings', 'page'],
    ['分拣设置', 'https://sort.localhost/settings', null],
  ]);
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
  const paths = MAIL_SUITE.flatMap((tab) => [tab, ...tab.pages])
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
