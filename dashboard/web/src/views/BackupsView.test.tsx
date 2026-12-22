import { screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { OpsStatus } from '../../../worker/src/api-types.ts';
import { healthy, NOW, status, type Scenario } from '../test/fixtures';
import { freezeClock, renderApp, serve, PATHS } from '../test/harness';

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
    signals: [{ code: 'backup_stale', severity: 'critical', metrics: {}, since: '2026-09-26T03:10:00.000Z' }],
  };
  const failed: OpsStatus = {
    ...status.todofyOk,
    signals: [{ code: 'backup_failed', severity: 'warning', metrics: {}, since: '2026-09-29T10:00:00.000Z' }],
  };
  const silent: OpsStatus = { ...status.mailHeroOk, app: 'watch', signals: [], last_backup_at: null };
  return {
    ...base,
    backup: { name: 'backupStatus', state: 'unconfigured' },
    ops: { ...base.ops, apps: [snapshot('mail-hero', stale), snapshot('todofy', failed), snapshot('watch', silent)] },
  };
}

describe('备份', () => {
  it("shows each app's backup as it reports it, in 应用's order, Home's own last", async () => {
    freezeClock();
    const calls = serve(mixed());
    renderApp('#/backups');
    expect(await screen.findByRole('heading', { level: 1, name: '备份' })).toBeInTheDocument();
    const grid = await screen.findByRole('list', { name: '各应用的备份' });
    const cards = within(grid).getAllByRole('region');
    const order = cards.map((card) => card.getAttribute('aria-labelledby'));
    expect(order.slice(0, 3)).toEqual(['backup-tasks-title', 'backup-mail-hero-title', 'backup-todofy-title']);
    expect(order.at(-1)).toBe('backup-home-title');
    const mail = within(grid).getByRole('region', { name: '邮件 › 收件' });
    expect(within(mail).getByText('备份过旧')).toBeInTheDocument();
    expect(within(mail).getByRole('link', { name: '邮件 › 收件' })).toHaveAttribute('href', '#/apps/mail-hero');
    expect(within(mail).getByText('上次完整备份').nextElementSibling?.querySelector('time')).toHaveAttribute(
      'dateTime',
      status.mailHeroOk.last_backup_at,
    );
    // One layout on every card: the time always under its label.
    for (const card of cards) expect(card.querySelector('.facts')).toHaveClass('facts-stacked');
    const todofy = within(grid).getByRole('region', { name: '邮件 › 摘要' });
    expect(within(todofy).getByText('上次失败')).toBeInTheDocument();
    expect(within(todofy).getByText('之前的完整备份仍在。')).toBeInTheDocument();
    // Home's own: no bucket, so nothing is backed up, said plainly.
    const own = within(grid).getByRole('region', { name: '个人控制台' });
    expect(within(own).getByText('未配置')).toBeInTheDocument();
    expect(within(own).getByText('这个部署没有绑定备份桶，不做备份。')).toBeInTheDocument();
    await waitFor(() => expect(calls.some((call) => call.path === PATHS.backupStatus)).toBe(true));
  });

  it('names the apps that report no backup once, and counts what needs a look', async () => {
    freezeClock();
    serve(mixed());
    renderApp('#/backups');
    expect(await screen.findByText(/^不报告备份：网页监视。$/)).toBeInTheDocument();
    // Every app of 应用 is either a card or named here, with why (Storage and the Newsletter console report through their
    // own Ops entrypoints: they are cards).
    const unlisted = screen.getByRole('list', { name: '没有列出的应用' });
    expect(
      within(unlisted)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['不报告备份：网页监视。', 'Home 不读状态：个人网站。']);
    expect(
      within(screen.getByRole('list', { name: '各应用的备份' })).queryByRole('region', { name: '网页监视' }),
    ).toBeNull();
    const numbers = screen.getByLabelText('备份概况');
    expect(
      within(numbers)
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toEqual(['有备份记录', '过旧或失败']);
    expect(within(numbers).getAllByRole('definition')[1]).toHaveTextContent('2');
  });

  it('gives an app Home only probes a card when its probe answers an OpsStatus', async () => {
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
    const grid = await screen.findByRole('list', { name: '各应用的备份' });
    expect(within(grid).getByRole('region', { name: '个人网站' })).toBeInTheDocument();
    expect(screen.queryByText(/^Home 不读状态/)).toBeNull();
  });

  it('claims no second copy or verification it has not been told about', async () => {
    freezeClock();
    serve(healthy());
    renderApp('#/backups');
    const grid = await screen.findByRole('list', { name: '各应用的备份' });
    // The overview has Home's own copy (made) and nothing of the apps': their cards say nothing of either.
    const own = within(grid).getByRole('region', { name: '个人控制台' });
    expect(await within(own).findByText('第二副本')).toBeInTheDocument();
    expect(own).not.toHaveTextContent(/校验|演练/);
    for (const card of within(grid)
      .getAllByRole('region')
      .filter((region) => region !== own))
      expect(card).not.toHaveTextContent(/副本|校验|演练/);
  });

  it('says nothing of the copies or verifications while the overview cannot be read', async () => {
    freezeClock();
    const calls = serve({ ...healthy(), overview: null });
    renderApp('#/backups');
    await screen.findByRole('list', { name: '各应用的备份' });
    await waitFor(() => expect(calls.some((call) => call.path === PATHS.backupOverview)).toBe(true));
    expect(screen.queryByText(/副本|校验|演练/)).toBeNull();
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
              second_copy: { copy_time: '2026-09-25T03:20:00Z', backup_time: '2026-09-25T03:10:00Z', stale: true },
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
    renderApp('#/backups');
    const grid = await screen.findByRole('list', { name: '各应用的备份' });
    const card = (name: string) => within(within(grid).getByRole('region', { name }));
    const fact = (name: string, label: string) => card(name).getByText(label).closest('.fact') as HTMLElement;
    await card('邮件 › 收件').findByText('第二副本');
    // A card's facts: the last complete backup, then its copy, then its verification.
    expect(
      card('邮件 › 收件')
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toEqual(['上次完整备份', '第二副本', '备份校验']);
    expect(fact('邮件 › 收件', '第二副本').querySelector('time')).toHaveAttribute('dateTime', '2026-09-25T03:20:00Z');
    expect(fact('邮件 › 收件', '第二副本')).toHaveTextContent(/过旧$/);
    expect(fact('邮件 › 收件', '备份校验')).toHaveTextContent(/^备份校验已校验，未演练 · /);
    expect(fact('邮件 › 收件', '备份校验')).not.toHaveTextContent('不是最新');
    expect(fact('邮件 › 摘要', '第二副本')).toHaveTextContent('第二副本复制失败：Storage 还没有允许它复制');
    expect(card('邮件 › 摘要').queryByText('备份校验')).toBeNull();
    expect(fact('个人控制台', '第二副本')).toHaveTextContent('第二副本未配置');
    expect(fact('个人控制台', '备份校验')).toHaveTextContent(/^备份校验校验未通过 · /);
  });
});
