/**
 * The health view (`/status`): the scheduler (the last and the next alarm, today's requests), the browser ledger ("JS
 * quota exhausted today" until 00:00 UTC), the daily backup, the counts, and every watch that is not well, grouped:
 * BROKEN, blocked by a bot challenge, refused by robots.txt, asked to slow down, out of JS quota, or failing its last
 * check. Beside the facts stands how many checks ran a day. On an empty store (a new object after a disaster) it offers the restore of a backup (docs/backup.md), and it
 * shows a restore's progress and its verification.
 */
import {
  BackupRestore_State,
  BackupStatus_State,
  type BackupRestore,
  type BackupStatus,
} from '@ziyixi/proto/common/backup/v1/backup_pb';
import { board, legend, panel, seriesColour } from '@ziyixi/ui-charts';
import type { ServiceStatus } from '@ziyixi/proto/watch/ui/v1/watch_ui_service_pb';
import type { Watch } from '@ziyixi/proto/watch/ui/v1/watch_pb';
import { historyOf, type History } from '../activity.ts';
import { api, backupApi, errorMessage, listAllWatches } from '../api.ts';
import { el, emptyState, fill, kitButton, textField, toast } from '@ziyixi/ui-dom';
import { HEALTH_GROUPS, healthGroup, METHODS, relative, when, type HealthGroup } from '../format.ts';
import type { ViewContext } from '../app.ts';
import { watchRow } from './watches.ts';
import { checksChart, countedSince } from './windows.ts';

const ORDER: readonly HealthGroup[] = ['broken', 'blocked', 'robots', 'rate_limited', 'js_quota', 'failing'];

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

/** The scheduler, the browser ledger, the counts and the backup, in words. */
function factList(status: ServiceStatus, now: number): HTMLElement {
  const browser = !status.browserEnabled
    ? '未开放'
    : status.browserQuotaExhausted
      ? `今日 JS 配额已用完（${when(status.browserQuotaResetTime)} 重置）`
      : `已用 ${String(Math.round(status.browserUsedMs / 1000))} / ${String(Math.round(status.browserLimitMs / 1000))} 秒`;
  const facts: (readonly [string, string])[] = [
    [
      '监视',
      `${String(status.activeWatchCount)} 正常 · ${String(status.brokenWatchCount)} 失效 · ${String(status.pausedWatchCount)} 已暂停`,
    ],
    [
      '变化',
      `${String(status.newChangeCount)} 新 · ${String(status.pendingChangeCount)} 待确认 · ${String(status.suppressedChangeCount)} 已过滤`,
    ],
    ['上次调度', relative(status.lastAlarmTime, now)],
    [
      '下次调度',
      status.nextAlarmTime === undefined ? '未设定（打开页面即会设定）' : relative(status.nextAlarmTime, now),
    ],
    ['今日请求', String(status.fetchCountToday)],
    ['浏览器（JS）', browser],
    ['备份', backupText(status.backup, now)],
    ['版本', status.build],
  ];
  return el('dl', { class: 'facts' }, ...facts.flatMap(([term, value]) => [el('dt', {}, term), el('dd', {}, value)]));
}

/** How many checks ran a day, by the way the pages were read. */
function checksPanel(history: History): HTMLElement {
  const used = history.reads.filter((read) => read.checks.some((count) => (count ?? 0) > 0));
  const since = history.countedFrom > 0 ? { note: countedSince(history, '') } : {};
  return panel(
    {
      title: '每天检查多少次',
      ...since,
      span: 7,
      aside: legend(used.map((read, place) => ({ name: METHODS[read.method] ?? '', colour: seriesColour(place) }))),
    },
    checksChart(history, 200),
  );
}

export async function renderHealth(ctx: ViewContext): Promise<void> {
  const body = el('div', {}, el('p', { class: 'status' }, '加载中…'));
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
      const groups = new Map<HealthGroup, typeof watches>();
      for (const watch of watches) {
        const group = healthGroup(watch);
        if (group !== null) groups.set(group, [...(groups.get(group) ?? []), watch]);
      }
      fill(
        body,
        board(
          panel({ title: '现在', span: activity === null ? 12 : 5 }, factList(status, now)),
          activity === null ? null : checksPanel(historyOf(activity, now)),
        ),
        restoreSection(ctx, status, watches, () => void load()),
        ...ORDER.filter((group) => groups.has(group)).map((group) =>
          el(
            'section',
            { class: `group group-${group}` },
            el('h2', {}, `${HEALTH_GROUPS[group]}（${String(groups.get(group)?.length ?? 0)}）`),
            el(
              'div',
              { class: 'list cards' },
              ...(groups.get(group) ?? []).map((watch) => watchRow(ctx, watch, () => void load())),
            ),
          ),
        ),
        groups.size === 0 ? emptyState('所有监视都正常') : null,
      );
    } catch (error) {
      body.replaceChildren(el('p', { class: 'status' }, errorMessage(error)));
    }
  };
  await load();
}
