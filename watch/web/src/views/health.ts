/**
 * The health view (`/status`), in one screen: a line on the scheduler, today's requests and the backup, how many checks
 * ran a day, the browser ledger ("used up today" until 00:00 UTC), which page could not be read on which day, and how
 * often the pages are checked. A page's row or day opens its window (windows.ts), which says what went wrong. On an
 * empty store (a new object after a disaster) it offers the restore of a backup (docs/backup.md), and it shows a
 * restore's progress and its verification.
 */
import {
  BackupRestore_State,
  BackupStatus_State,
  type BackupRestore,
  type BackupStatus,
} from '@ziyixi/proto/common/backup/v1/backup_pb';
import {
  board,
  chartBox,
  columns,
  facts,
  figure,
  legend,
  matrix,
  monthDay,
  panel,
  seriesColour,
  split,
  type MatrixCell,
} from '@ziyixi/ui-charts';
import { ReadActivity_Method } from '@ziyixi/proto/watch/ui/v1/activity_pb';
import type { ServiceStatus } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import { FailureReason, Watch_State, type Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { daysOf, historyOf, type History } from '../activity.ts';
import { api, backupApi, errorMessage, listAllWatches } from '../api.ts';
import { el, emptyState, fill, kitButton, textField, toast } from '@ziyixi/ui-dom';
import { failureText, healthGroup, METHODS, relative, secondsText, watchIdOf, when } from '../format.ts';
import type { ViewContext } from '../app.ts';
import {
  checksChart,
  countedSince,
  failingList,
  intervalsChart,
  openPage,
  readingCells,
  type WindowData,
} from './windows.ts';

/** The most pages the failure chart draws. */
const FAILED_ROWS = 8;

/** The daily backup as the status embeds it (common.backup.v1's BackupStatus): its last one, and a failed last job. */
function backupText(backup: BackupStatus | undefined, now: number): string {
  const failed = backup?.state === BackupStatus_State.FAILED ? '上次失败，稍后自动重试' : '';
  const last = backup?.lastBackupTime;
  if (last === undefined) return failed === '' ? '尚无备份' : failed;
  return failed === '' ? relative(last, now) : `${relative(last, now)}（${failed}）`;
}

/** What a restore did: its state, and the rows and page evidence it checked once it has any. */
function restoreLines(restore: BackupRestore, running: boolean): HTMLElement[] {
  const lines: HTMLElement[] = [];
  const state = running
    ? `正在从 ${restore.backup} 恢复，完成前不能修改；刷新查看进度`
    : restore.state === BackupRestore_State.SUCCEEDED
      ? `已从 ${restore.backup} 恢复（${when(restore.endTime)}）`
      : `从 ${restore.backup} 恢复失败（${restore.errorCode}），可以重新开始`;
  lines.push(el('p', {}, state));
  if (restore.tables.length > 0) {
    lines.push(
      el(
        'ul',
        { class: 'restore-check' },
        ...restore.tables.map((table) =>
          el('li', {}, `${table.table} ${String(table.restoredRowCount)} / ${String(table.expectedRowCount)} 行`),
        ),
      ),
    );
    const objects = restore.objects;
    lines.push(
      el(
        'p',
        {},
        `页面证据：恢复 ${String(objects?.restoredCount ?? 0)} · 已有 ${String(objects?.presentCount ?? 0)} · 缺失 ${String(objects?.missingCount ?? 0)} · 校验不符 ${String(objects?.mismatchedCount ?? 0)}`,
      ),
    );
  }
  return lines;
}

/** A restore's progress and verification, and on an empty store (or after a failed restore) the way to start one. */
function restoreSection(
  ctx: ViewContext,
  status: ServiceStatus,
  watches: readonly Watch[],
  reload: () => void,
): HTMLElement | null {
  const restore = status.backup?.restore;
  const running = restore?.state === BackupRestore_State.RUNNING;
  const canStart = restore?.state === BackupRestore_State.FAILED || (!running && watches.length === 0);
  if (restore === undefined && !canStart) return null;
  const lines: HTMLElement[] = [];
  if (restore !== undefined) lines.push(...restoreLines(restore, running));
  if (canStart) {
    const input = el('input', {
      type: 'text',
      name: 'backup',
      'aria-label': '备份名称',
      placeholder: '留空恢复最新备份，或 backups/2026-10-28T112300Z/',
    });
    const restore = () => {
      start.disabled = true;
      backupApi.restoreBackup({ name: 'backupStatus', backup: input.value.trim() }).then(reload, (error: unknown) => {
        start.disabled = false;
        toast(errorMessage(error), { tone: 'danger' });
      });
    };
    const start = kitButton('从备份恢复', () => {
      void ctx.host
        .confirm({ title: '把备份恢复到这个空的存储？', body: '恢复完成前不能修改。', confirmLabel: '恢复' })
        .then((yes) => {
          if (yes) restore();
        });
    });
    lines.push(el('div', { class: 'row' }, textField(input), start));
  }
  return el('section', { class: 'restore' }, el('h2', {}, '从备份恢复'), ...lines);
}

/** The scheduler, today's requests, the backup and the version, in one line. */
function factLine(status: ServiceStatus, now: number): HTMLElement {
  const watched = status.activeWatchCount + status.brokenWatchCount;
  return facts([
    { name: '读得到', value: `${String(status.activeWatchCount)} / ${String(watched)} 个页面` },
    { name: '上次检查', value: relative(status.lastAlarmTime, now) },
    { name: '下次', value: status.nextAlarmTime === undefined ? '没有安排' : relative(status.nextAlarmTime, now) },
    { name: '今天打开网页', value: `${status.fetchCountToday.toLocaleString('en-US')} 次` },
    { name: '备份', value: backupText(status.backup, now) },
    { name: '版本', value: status.build },
  ]);
}

/** The ways of reading that were used, in the order and colours the charts draw them. */
const usedReads = ({ reads }: History) =>
  reads
    .filter((read) => read.checks.some((count) => (count ?? 0) > 0))
    .map((read, place) => ({ ...read, name: METHODS[read.method] ?? '', colour: seriesColour(place) }));

/** How many checks ran a day, by the way the pages were read. */
function checksPanel(history: History): HTMLElement {
  const since = history.countedFrom > 0 ? { note: countedSince(history, '') } : {};
  return panel(
    {
      title: '每天检查多少次',
      ...since,
      span: 8,
      aside: legend(usedReads(history)),
    },
    checksChart(history, 230),
  );
}

/** The seconds a page may take in a browser today, how many are used, and the pages opened this way a day. */
function browserPanel(status: ServiceStatus, history: History): HTMLElement {
  const title = '浏览器今天用了多少';
  if (!status.browserEnabled) return panel({ title, span: 4 }, emptyState('没有开放', '页面都是直接读取的。'));
  const [used, limit] = [status.browserUsedMs / 1000, status.browserLimitMs / 1000];
  const browser = usedReads(history).find((read) => read.method === ReadActivity_Method.BROWSER);
  const colour = browser?.colour ?? seriesColour(0);
  const perDay = '每天用浏览器打开几次';
  const reset = `${when(status.browserQuotaResetTime)} 重新算`;
  return figure(
    {
      title,
      number: String(Math.round(used)),
      unit: `/ ${String(Math.round(limit))} 秒`,
      sub: status.browserQuotaExhausted ? `今天的用完了，${reset}` : reset,
      span: 4,
    },
    chartBox(
      split({
        label: title,
        max: limit,
        parts: [
          {
            name: '用了',
            value: used,
            text: secondsText(used),
            colour: status.browserQuotaExhausted ? 'warn' : colour,
          },
        ],
      }),
    ),
    ...(browser === undefined
      ? []
      : [
          el('p', { class: 'chart-name' }, perDay),
          chartBox(
            columns({
              label: perDay,
              at: history.days.map(monthDay),
              series: [{ name: browser.name, values: browser.checks, colour }],
              height: 150,
              every: 7,
            }),
          ),
        ]),
  );
}

/** The pages that failed in the days shown or fail now, the ones that fail now first, then by how often. */
export function failedWatches(history: History, watches: readonly Watch[]): Watch[] {
  const ranked = watches.map((watch) => ({
    watch,
    now: healthGroup(watch) === null ? 0 : 1,
    failed: daysOf(history, watchIdOf(watch.name)).reduce((sum, count) => sum + count.failed, 0),
  }));
  return ranked
    .filter(({ now, failed }) => now + failed > 0)
    .sort((a, b) => b.now - a.now || b.failed - a.failed)
    .map(({ watch }) => watch);
}

/** The days of a page; today says what is wrong with it now, while it is looked at. */
function cellsOf(history: History, watch: Watch): MatrixCell[] {
  const cells = readingCells(history, watch);
  if (healthGroup(watch) === null || watch.state === Watch_State.PAUSED) return cells;
  const health = watch.health;
  const text = failureText(health?.lastFailure ?? FailureReason.UNSPECIFIED, health?.lastHttpStatus);
  return [...cells.slice(0, -1), { state: watch.state === Watch_State.BROKEN ? 'danger' : 'warn', text }];
}

function failuresPanel(windows: WindowData): HTMLElement {
  const { history, watches } = windows;
  const failed = failedWatches(history, [...watches.values()]);
  const shown = failed.slice(0, FAILED_ROWS);
  const idAt = (row: number) => watchIdOf(shown[row]?.name ?? '');
  const notes = [
    ...(history.countedFrom > 0 ? [countedSince(history, '')] : []),
    ...(failed.length > shown.length ? [`只画最多的 ${String(shown.length)} 个`] : []),
  ];
  return panel(
    {
      title: '哪天没读到页面',
      ...(notes.length === 0 ? {} : { note: notes.join('，') }),
      span: 8,
      aside: legend([
        { name: '有几次没读到', colour: 'warn' },
        { name: '一直读不到', colour: 'danger' },
      ]),
    },
    shown.length === 0
      ? emptyState('每个页面都读到了')
      : chartBox(
          matrix({
            label: '每个页面哪天没读到',
            at: history.days.map(monthDay),
            rows: shown.map((watch, row) => ({
              name: watch.displayName,
              cells: cellsOf(history, watch),
              pickName: () => openPage(windows, idAt(row)),
            })),
            rowHeight: 24,
            every: 3,
            pick: (row, day) => openPage(windows, idAt(row), day),
          }),
        ),
  );
}

/** Without the history: the pages that cannot be read now, each a way to its page. */
function withoutHistory(ctx: ViewContext, watches: readonly Watch[]): HTMLElement {
  return board(
    panel(
      { title: '现在读不到的页面' },
      failingList(watches, (id) => ctx.go(`/watches/${id}`)) ?? emptyState('现在每个页面都能读到'),
    ),
  );
}

function boards(status: ServiceStatus, windows: WindowData): HTMLElement[] {
  const { history, watches } = windows;
  return [
    board(checksPanel(history), browserPanel(status, history)),
    board(
      failuresPanel(windows),
      panel({ title: '多久检查一次', note: '在盯的页面，按间隔分', span: 4 }, intervalsChart(watches.values())),
    ),
  ];
}

export async function renderHealth(ctx: ViewContext): Promise<void> {
  const body = el('div', { class: 'overview' }, el('p', { class: 'status' }, '加载中…'));
  ctx.main.replaceChildren(el('h1', { class: 'visually-hidden' }, '运行'), body);
  const load = async () => {
    try {
      const [status, watches, activity] = await Promise.all([
        api.getServiceStatus({ name: 'serviceStatus' }),
        listAllWatches(),
        // What is wrong now must show even when the history cannot be read.
        api.getActivity({ name: 'activity' }).catch(() => null),
      ]);
      const now = ctx.host.now();
      const windows = activity && {
        ctx,
        history: historyOf(activity, now),
        watches: new Map(watches.map((watch) => [watchIdOf(watch.name), watch])),
        changed: () => undefined,
      };
      fill(
        body,
        factLine(status, now),
        ...(watches.length === 0
          ? [emptyState('还没有监视')]
          : windows === null
            ? [withoutHistory(ctx, watches)]
            : boards(status, windows)),
        restoreSection(ctx, status, watches, () => void load()),
      );
    } catch (error) {
      body.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
    }
  };
  await load();
}
