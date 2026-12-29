import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { OpsStatus } from '../../../worker/src/api-types.ts';
import { healthy, NOW, status, type Scenario } from '../test/fixtures';
import { apiError, freezeClock, instead, renderApp, serve, PATHS } from '../test/harness';
import { BackupsView } from './BackupsView';

/** mail-hero's backup past its age, Todofy's last job failed, the watch app reports none, Fleet unread. */
function mixed(): Scenario {
  const base = healthy();
  const snapshot = (entry: string, value: OpsStatus) => ({
    entry,
    reachable: true,
    checked_at: value.generated_at,
    error: null,
    consecutive_failures: 0,
    status: value,
    status_at: value.generated_at,
  });
  const stale: OpsStatus = {
    ...status.mailHeroOk,
    signals: [{ code: 'backup_stale', metrics: {}, since: '2026-09-26T03:10:00.000Z' }],
  };
  const failed: OpsStatus = {
    ...status.todofyOk,
    signals: [{ code: 'backup_failed', metrics: {}, since: '2026-09-29T10:00:00.000Z' }],
  };
  const silent: OpsStatus = { ...status.mailHeroOk, app: 'watch', signals: [], last_backup_at: null };
  return {
    ...base,
    backup: { name: 'backupStatus', state: 'unconfigured' },
    ops: { ...base.ops, apps: [snapshot('mail-hero', stale), snapshot('todofy', failed), snapshot('watch', silent)] },
  };
}

/** The chart's rows: each app that reports a backup, by group; a click opens it. */
const lanes = async () => {
  const chart = await screen.findByRole('region', { name: '每份备份有多新' });
  return within(chart);
};
const openBackup = async (user: UserEvent, name: string) => {
  await user.click((await (await lanes()).findAllByRole('button', { name: new RegExp(`^${name}`) }))[0] as HTMLElement);
  return screen.findByRole('dialog', { name: `${name}的备份` });
};
const facts = () => document.querySelector('.pc-facts') as HTMLElement;

describe('备份', () => {
  it("draws each app's backup as it reports it on one time axis, by group, Home's own among them", async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve(mixed());
    renderApp('#/backups');
    expect(await screen.findByRole('heading', { level: 1, name: '备份' })).toBeInTheDocument();
    const mail = await openBackup(user, '邮件 › 收件');
    expect(within(mail).getByText('备份过旧')).toBeInTheDocument();
    expect(within(mail).getByRole('link', { name: '邮件 › 收件 的应用页 →' })).toHaveAttribute(
      'href',
      '#/apps/mail-hero',
    );
    expect(within(mail).getByText('上次完整备份').nextElementSibling?.querySelector('time')).toHaveAttribute(
      'dateTime',
      status.mailHeroOk.last_backup_at,
    );
    await user.click(within(mail).getByRole('button', { name: '关闭' }));
    const todofy = await openBackup(user, '邮件 › 摘要');
    expect(within(todofy).getByText('上次失败')).toBeInTheDocument();
    expect(within(todofy).getByText('之前的完整备份仍在。')).toBeInTheDocument();
    await user.click(within(todofy).getByRole('button', { name: '关闭' }));
    // Home's own: no bucket, so nothing is backed up, said plainly.
    const own = await openBackup(user, '个人控制台');
    expect(within(own).getByText('未配置')).toBeInTheDocument();
    expect(within(own).getByText('这个部署没有绑定备份桶，不做备份。')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((call) => call.path === PATHS.backupStatus)).toBe(true));
  });

  it('names the apps that report no backup once, and those that need a look', async () => {
    freezeClock();
    serve(mixed());
    renderApp('#/backups');
    const chart = await lanes();
    // Every app of 应用 is either a row or named here, with why (Storage and the Newsletter console report through their
    // own Ops entrypoints: they are rows).
    expect(facts()).toHaveTextContent('不报告备份 1 个');
    expect(screen.getByText(/^没有画在上面的/)).toHaveTextContent('不报告备份 网页监视');
    expect(screen.getByText(/^没有画在上面的/)).toHaveTextContent('Home 不读状态 个人网站');
    expect(facts()).toHaveTextContent('过旧或失败 邮件 › 收件、邮件 › 摘要');
    expect(chart.queryByRole('button', { name: /^网页监视/ })).toBeNull();
  });

  it('gives an app Home only probes a row when its probe answers an OpsStatus', async () => {
    freezeClock();
    const base = mixed();
    const site: OpsStatus = { ...status.mailHeroOk, app: 'website', signals: [] };
    const card = {
      entry: 'website',
      reachable: true,
      checked_at: site.generated_at,
      error: null,
      consecutive_failures: 0,
      status: site,
      status_at: site.generated_at,
    };
    serve({ ...base, ops: { ...base.ops, apps: [...base.ops.apps, card] } });
    renderApp('#/backups');
    expect((await (await lanes()).findAllByRole('button', { name: /^个人网站/ })).length).toBeGreaterThan(0);
    expect(facts()).not.toHaveTextContent('Home 不读状态');
  });

  it('claims no second copy or verification it has not been told about', async () => {
    freezeClock();
    const user = userEvent.setup();
    serve(healthy());
    renderApp('#/backups');
    // The overview has Home's own copy (made) and nothing of the apps': theirs say nothing of either.
    const copied = await screen.findByRole('region', { name: '有第二副本' });
    await waitFor(() => expect(copied).toHaveTextContent(/1 \/ \d+ 个应用/));
    expect(facts()).not.toHaveTextContent('第二副本有问题');
    expect(screen.getByRole('region', { name: '读回来校验过' })).toHaveTextContent(/0 \/ \d+ 个应用/);
    const own = await openBackup(user, '个人控制台');
    expect(within(own).getByText('第二副本')).toBeInTheDocument();
    expect(own).not.toHaveTextContent(/校验|演练/);
    await user.click(within(own).getByRole('button', { name: '关闭' }));
    expect(await openBackup(user, '邮件 › 收件')).not.toHaveTextContent(/副本|校验|演练/);
  });

  it('says of the copies and verifications that it cannot read them, never that there are none', async () => {
    freezeClock();
    const user = userEvent.setup();
    const calls = serve({ ...healthy(), overview: null });
    renderApp('#/backups');
    await waitFor(() => expect(calls.some((call) => call.path === PATHS.backupOverview)).toBe(true));
    // Not read is not none: the cards count nothing, and the page says why.
    expect(await screen.findByText(/^读不到第二副本和读回校验的记录：/)).toBeInTheDocument();
    for (const name of ['有第二副本', '读回来校验过'])
      expect(screen.getByRole('region', { name })).toHaveTextContent(/— \/ \d+ 个应用/);
    const own = await openBackup(user, '个人控制台');
    for (const label of ['第二副本', '备份校验'])
      expect(within(own).getByText(label).closest('.fact')).toHaveTextContent(`${label}读不到`);
  });

  it("says that Home's own backup could not be read, not that it is still being read", async () => {
    freezeClock();
    const user = userEvent.setup();
    serve(healthy());
    instead(PATHS.backupStatus, () => apiError(409, 'aborted', '读取失败'));
    renderApp('#/backups');
    await waitFor(async () => expect(await openBackup(user, '个人控制台')).toHaveTextContent('无法读取'));
    const own = screen.getByRole('dialog', { name: '个人控制台的备份' });
    expect(own).toHaveTextContent('这次没有读到它的备份状态。');
    expect(own).toHaveTextContent('上次完整备份—');
    expect(own).not.toHaveTextContent(/读取中|没有记录/);
  });

  it('keeps its charts as they are drawn while the clock goes on, until it reads again', async () => {
    freezeClock();
    const scenario = mixed();
    serve(scenario);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = (now: Date) => (
      <QueryClientProvider client={client}>
        <BackupsView registry={scenario.registry} ops={scenario.ops} now={now} />
      </QueryClientProvider>
    );
    const { rerender } = render(page(NOW));
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const papers = () => [...document.querySelectorAll('.pc-chart-paper')];
    const drawn = papers();
    expect(drawn.length).toBeGreaterThan(1);
    // A repaint would close the tip the owner is reading: every chart is still the same element.
    rerender(page(new Date(NOW.getTime() + 15_000)));
    expect(papers().map((paper) => drawn.indexOf(paper))).toEqual(drawn.map((_, index) => index));
  });

  it("shows each backup's second copy and newest verification as the overview answers them", async () => {
    freezeClock();
    const mail = status.mailHeroOk.last_backup_at as string;
    const at = NOW.toISOString();
    serve({
      ...mixed(),
      overview: {
        name: 'backupOverview',
        apps: [
          {
            entry: 'mail-hero',
            status_at: at,
            backup: {
              name: 'backupStatus',
              last_backup_time: mail,
              second_copy: {
                copy_time: '2026-09-25T03:20:00Z',
                backup_time: '2026-09-25T03:10:00Z',
                stale: true,
                missing_file_count: 2,
              },
              verification: { result: 'passed', end_time: '2026-09-29T04:00:00Z', backup_time: mail },
            },
          },
          {
            entry: 'todofy',
            status_at: at,
            backup: {
              name: 'backupStatus',
              last_backup_time: status.todofyOk.last_backup_at as string,
              second_copy: { error_code: 'caller_not_allowed' },
            },
          },
          { entry: 'watch', status_at: at, backup: { name: 'backupStatus' } },
          {
            entry: 'home',
            status_at: null,
            backup: {
              name: 'backupStatus',
              state: 'unconfigured',
              second_copy: { state: 'not_configured' },
              verification: { result: 'failed', end_time: '2026-09-29T15:00:00Z', backup_time: '2026-09-28T16:00:00Z' },
            },
          },
        ],
      },
    });
    const user = userEvent.setup();
    renderApp('#/backups');
    const fact = (dialog: HTMLElement, label: string) =>
      within(dialog).getByText(label).closest('.fact') as HTMLElement;
    await waitFor(() =>
      expect(screen.getByRole('region', { name: '有第二副本' })).toHaveTextContent(/1 \/ \d+ 个应用/),
    );
    // Named without opening a window; an app that copies nothing is no trouble.
    expect(facts()).toHaveTextContent(/第二副本有问题 邮件 › 收件、邮件 › 摘要(?!、)/);
    const own = await openBackup(user, '邮件 › 收件');
    // Its facts: the last complete backup, then its copy, then its verification.
    expect(
      within(own)
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toEqual(['上次完整备份', '第二副本', '备份校验']);
    expect(fact(own, '第二副本').querySelector('time')).toHaveAttribute('dateTime', '2026-09-25T03:20:00Z');
    expect(fact(own, '第二副本')).toHaveTextContent(/ · 过旧 · 上次核对有 2 个文件缺失或变了$/);
    expect(fact(own, '备份校验')).toHaveTextContent(/^备份校验已校验，未演练 · /);
    expect(fact(own, '备份校验')).not.toHaveTextContent('不是最新');
    await user.click(within(own).getByRole('button', { name: '关闭' }));
    const todofy = await openBackup(user, '邮件 › 摘要');
    expect(fact(todofy, '第二副本')).toHaveTextContent('第二副本复制失败：「存储」还没有允许它复制');
    expect(within(todofy).queryByText('备份校验')).toBeNull();
    await user.click(within(todofy).getByRole('button', { name: '关闭' }));
    const home = await openBackup(user, '个人控制台');
    expect(fact(home, '第二副本')).toHaveTextContent('第二副本未配置');
    expect(fact(home, '备份校验')).toHaveTextContent(/^备份校验校验未通过 · /);
  });
});
