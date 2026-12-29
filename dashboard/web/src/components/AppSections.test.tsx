import { render, screen, within } from '@testing-library/react';
import type { OpsStatus, RegistryEntry } from '../../../worker/src/api-types.ts';
import type { BackupStatus } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { AppBackup } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import watchOk from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-ok.json';
import watchDegraded from '../../../../contracts/ops-v1/fixtures/OpsStatus/watch-degraded.json';
import { appBackup } from '../lib/backup';
import { signalName } from '../lib/signals';
import { registry } from '../test/fixtures';
import { BackupSection, healthOf, SignalsSection, StatusNotices } from './AppSections';

const NOW = new Date('2026-10-01T14:05:00Z');
const REG = registry();
const WATCH = REG.entries.find((entry) => entry.id === 'watch') as RegistryEntry;

const card = (status: OpsStatus) => ({
  entry: status.app,
  reachable: true,
  checked_at: status.generated_at,
  error: null,
  consecutive_failures: 0,
  status,
  status_at: status.generated_at,
});

function show(status: OpsStatus) {
  render(<SignalsSection reg={REG} entry={WATCH} card={card(status)} state={undefined} now={NOW} />);
}

describe("信号 on the watch app's page", () => {
  it('shows its healthy modes as usual and every counter by name, never a raw code', () => {
    show(watchOk as unknown as OpsStatus);
    const modes = screen.getByRole('list', { name: '运行模式' });
    expect(within(modes).getByText(/维护模式：关/)).toBeInTheDocument();
    expect(within(modes).queryByText('（非常规）')).toBeNull();
    for (const code of Object.keys(watchOk.counters)) expect(screen.queryByText(new RegExp(`^${code}\\b`))).toBeNull();
    expect(within(screen.getByLabelText('计数')).getByText('今日抓取')).toBeInTheDocument();
    expect(screen.getByText('没有活动信号。')).toBeInTheDocument();
  });

  it('names its signals in Chinese, the code kept out of the text', () => {
    show(watchDegraded as unknown as OpsStatus);
    for (const signal of watchDegraded.signals) expect(signalName(REG, 'watch', signal.code)).not.toBe(signal.code);
    const signals = screen.getByRole('list', { name: '当前信号' });
    expect(within(signals).getByText('有监视已失效')).toBeInTheDocument();
    expect(within(signals).getByText('调度已停止')).toBeInTheDocument();
    for (const signal of watchDegraded.signals) expect(signals).not.toHaveTextContent(signal.code);
  });
});

describe("the app page's status", () => {
  it("words an app's own health, and says when Home could not read it", () => {
    const status = watchOk as unknown as OpsStatus;
    expect(healthOf(status)).toEqual({ label: '正常', tone: 'ok' });
    expect(healthOf({ ...status, health: 'degraded' })).toEqual({ label: '降级', tone: 'warn' });
    render(
      <StatusNotices
        card={{ ...card(status), reachable: false, error: 'timeout', consecutive_failures: 2 }}
        now={NOW}
      />,
    );
    expect(screen.getByText(/最近一次读取应用状态失败：.*（连续 2 次）/)).toBeInTheDocument();
  });
});

describe('备份 of an app that verifies and copies its backups', () => {
  const VERIFIED = Date.parse('2026-10-01T13:00:00Z');
  const BACKED_UP = Date.parse(watchOk.last_backup_at);
  /** A synthetic Tasks status (the watch app's fixture under Tasks' name) with the verification's and copy's counters. */
  const reporting = (counters: Record<string, number> = {}) =>
    ({ ...watchOk, app: 'tasks', counters: { ...watchOk.counters, ...counters } }) as unknown as OpsStatus;
  /** GetBackupOverview's entry for it: what the Worker reads from those counters (worker backup-overview.ts). */
  const extra = (patch: Partial<BackupStatus> = {}): AppBackup => ({
    entry: 'tasks',
    status_at: '2026-10-01T14:00:00.000Z',
    backup: { name: 'backupStatus', last_backup_time: watchOk.last_backup_at, ...patch },
  });
  const showBoth = (status: OpsStatus, overview: AppBackup | undefined) => {
    const detail = card(status);
    render(
      <>
        <SignalsSection reg={REG} entry={WATCH} card={detail} state={undefined} now={NOW} />
        <BackupSection backup={appBackup(detail)} extra={overview} unread={null} now={NOW} />
      </>,
    );
  };

  it('shows the copy and the last verification as facts beside the last backup, not as raw counters', () => {
    const copied = BACKED_UP + 30_000;
    showBoth(
      reporting({
        backup_verify_at_ms: VERIFIED,
        backup_verify_ok: 1,
        backup_verify_backup_at_ms: BACKED_UP,
        second_copy_at_ms: copied,
        second_copy_backup_at_ms: BACKED_UP,
      }),
      extra({
        second_copy: { copy_time: new Date(copied).toISOString(), backup_time: new Date(BACKED_UP).toISOString() },
        verification: {
          result: 'passed',
          end_time: new Date(VERIFIED).toISOString(),
          backup_time: new Date(BACKED_UP).toISOString(),
        },
      }),
    );
    for (const code of [
      'backup_verify_at_ms',
      'backup_verify_ok',
      'backup_verify_backup_at_ms',
      'second_copy_at_ms',
      'second_copy_backup_at_ms',
    ]) {
      expect(screen.queryByText(new RegExp(code))).toBeNull();
    }
    // No epoch milliseconds as a grouped number either, and none of them under 全部计数.
    expect(screen.queryByText(/\d{1,3}(,\d{3}){4}/)).toBeNull();
    expect(within(screen.getByLabelText('计数')).queryByText(/校验|副本/)).toBeNull();
    const verified = screen.getByText('备份校验').closest('.fact') as HTMLElement;
    expect(verified).toHaveTextContent('已校验，未演练');
    expect(verified.querySelector('time')).toHaveAttribute('datetime', new Date(VERIFIED).toISOString());
    expect(verified).not.toHaveTextContent('不是最新');
    const copy = screen.getByText('第二副本').closest('.fact') as HTMLElement;
    expect(copy.querySelector('time')).toHaveAttribute('datetime', new Date(copied).toISOString());
    expect(copy).not.toHaveTextContent(/失败|过旧/);
  });

  it('says when the last verification failed or checked an older backup, and when the copy failed or is stale', () => {
    showBoth(
      reporting(),
      extra({
        second_copy: {
          copy_time: '2026-09-20T12:00:00Z',
          backup_time: '2026-09-20T11:59:00Z',
          error_code: 'copy_conflict',
          stale: true,
        },
        verification: {
          result: 'failed',
          end_time: new Date(VERIFIED).toISOString(),
          backup_time: '1970-01-01T00:00:00.001Z',
        },
      }),
    );
    const verified = screen.getByText('备份校验').closest('.fact') as HTMLElement;
    expect(verified).toHaveTextContent('校验未通过');
    expect(verified).toHaveTextContent('校验的不是最新一份');
    const copy = screen.getByText('第二副本').closest('.fact') as HTMLElement;
    expect(copy).toHaveTextContent(/^第二副本复制失败：Dropbox 里同名对象内容不同 · 上一份 .* · 过旧$/);
  });

  it('says how many files the last check of the copy found gone, beside when the newest was made', () => {
    showBoth(
      reporting(),
      extra({
        second_copy: { copy_time: '2026-10-01T12:00:00Z', backup_time: '2026-10-01T11:59:00Z', missing_file_count: 1 },
      }),
    );
    const copy = screen.getByText('第二副本').closest('.fact') as HTMLElement;
    expect(copy).toHaveTextContent(/^第二副本.+ · 上次核对有 1 个文件缺失或变了$/);
    expect(copy).not.toHaveTextContent(/失败|过旧/);
  });

  it('has no copy or verification fact before the app reports one, or before the overview answers', () => {
    showBoth(reporting(), extra());
    expect(screen.queryByText(/副本|校验|演练/)).toBeNull();
  });

  it('has no such fact while the overview is not read', () => {
    showBoth(reporting(), undefined);
    expect(screen.queryByText(/副本|校验|演练/)).toBeNull();
  });
});
