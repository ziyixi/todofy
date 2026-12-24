/** The trash: when what is in it leaves for good, and each cleanup batch. */
import { chartBox, columns, monthDay, type State } from '@ziyixi/ui-charts';
import { CleanupBatch_State as Batch, type CleanupBatch } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { el, kitLink, type Child } from '@ziyixi/ui-dom';
import { APPS, appUrl } from '@ziyixi/ui-shell';
import { bytes, DAY, ms, num, when } from '../format.ts';
import { cleanupReason } from '../names.ts';
import { heading, marked, note, rows, type Detail, type Page } from '../page.ts';
import { heldFiles, inTrash, leaving } from '../standing.ts';
import { cleanupSwitch, quotaOf } from './namespace.ts';

const STATES: Readonly<Partial<Record<Batch, readonly [State, string]>>> = {
  [Batch.RUNNING]: ['ok', '正在清理'],
  [Batch.TRASHED]: ['ok', '在回收站'],
  [Batch.RESTORING]: ['ok', '正在移回'],
  [Batch.RESTORED]: ['idle', '已移回'],
  [Batch.PURGING]: ['ok', '正在永久删除'],
  [Batch.PURGED]: ['idle', '已永久删除'],
  [Batch.FAILED]: ['warn', '没有执行'],
  [Batch.HELD]: ['warn', '留在回收站'],
};

/** What a batch still waits for, or why it stopped. */
function next(page: Page, batch: CleanupBatch): string {
  if (batch.failureReason !== '') return cleanupReason(batch.failureReason);
  if (batch.state !== Batch.TRASHED) return '';
  const on = quotaOf(page, batch.namespace);
  if (on?.cleanupEnabled !== true) return '清理已关闭，先不删';
  return ms(batch.purgeTime) === 0 ? '' : `${when(ms(batch.purgeTime), page.model.now)} 永久删除`;
}

/** The owner confirms this exact batch on Home. The link cannot start a restore. */
function restoreLink(batch: CleanupBatch): Child {
  if (batch.state !== Batch.TRASHED && batch.state !== Batch.HELD) return null;
  const home = APPS.find(({ id }) => id === 'home');
  const target = `${batch.namespace}:${batch.manifestId}`;
  if (home === undefined || target.length > 128) return '批次标识无法提交给个人控制台';
  const path = `/#/apps/storage/restore/${encodeURIComponent(batch.namespace)}:${encodeURIComponent(batch.manifestId)}`;
  return el(
    'a',
    {
      class: 'pc-btn',
      'data-size': 's',
      href: appUrl(home, window.location, path),
      'aria-label': `移回 ${batch.namespace} 的批次 ${batch.manifestId}`,
    },
    '移回',
  );
}

/** One batch as a line: how it stands, how much it holds and what comes next. */
export function batchLine(page: Page, batch: CleanupBatch): readonly [Child, ...Child[]] {
  const [state, word] = STATES[batch.state] ?? ['unknown', '还不知道'];
  const more = next(page, batch);
  if (batch.state === Batch.HELD) {
    const back = batch.entryCount - batch.heldCount;
    const rest = back > 0 ? `，其余 ${num(back)} 个已移回` : '';
    // The batch's bytes are all of its files', so they are left out where most of them went back.
    return [marked(state, `${num(batch.heldCount)} 个留在回收站${rest}`), more, restoreLink(batch)];
  }
  return [
    marked(state, `${word}，${num(batch.entryCount)} 个文件`),
    bytes(batch.totalBytes),
    ...(more === '' ? [] : [more]),
    restoreLink(batch),
  ];
}

export function trashDetail(page: Page): Detail {
  const { overview, now } = page.model;
  const waiting = inTrash(overview.cleanupBatches);
  const due = leaving(overview);
  const held = heldFiles(overview.cleanupBatches);
  const paused = new Set(
    overview.cleanupBatches
      .filter((batch) => batch.state === Batch.RESTORED || batch.state === Batch.HELD)
      .map((batch) => batch.namespace)
      .filter((namespace) => quotaOf(page, namespace)?.cleanupEnabled === false),
  );
  const restoring = overview.cleanupBatches.some((batch) => batch.state === Batch.RESTORING);
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const days = Array.from({ length: 15 }, (_, index) => new Date(midnight + index * DAY + DAY / 2));
  const perDay = days.map((day) =>
    due
      .filter((batch) => new Date(ms(batch.purgeTime)).toDateString() === day.toDateString())
      .reduce((sum, batch) => sum + batch.totalBytes, 0),
  );
  return {
    title: '回收站',
    body: [
      ...(waiting.length + held === 0 && !restoring
        ? [note('现在是空的。旧备份会先移到这里，14 天后才永久删除。')]
        : []),
      ...(due.length === 0
        ? []
        : [
            chartBox(
              columns({
                label: '接下来每天永久删除多少',
                at: days.map((day) => monthDay(day.getTime())),
                series: [{ name: '永久删除', values: perDay }],
                format: bytes,
                height: 170,
                every: 2,
              }),
            ),
            note('旧备份先在这里放 14 天，到期永久删除。'),
          ]),
      ...(waiting.length === due.length
        ? []
        : [note(`有 ${num(waiting.length - due.length)} 批先不删：这些应用的清理关着，重新打开以后才会删除。`)]),
      ...(held === 0 ? [] : [note(`有 ${num(held)} 个文件没能移回原处，留在回收站里，一直留着，不会自动删除。`)]),
      ...(waiting.length + held > 0
        ? [note('点「移回」后，在个人控制台核对批次，用通行密钥确认。移回后会暂停这个应用的清理。')]
        : []),
      ...(restoring ? [kitLink('查看移回进度', () => void page.again())] : []),
      ...[...paused].map((namespace) => cleanupSwitch(page, namespace, `重新允许“${page.name(namespace)}”清理旧文件`)),
      ...(overview.cleanupBatches.length === 0
        ? []
        : [
            heading('最近的清理'),
            rows(
              overview.cleanupBatches.map((batch) => {
                const [first, ...rest] = batchLine(page, batch);
                return [page.name(batch.namespace), first, ...rest] as const;
              }),
            ),
          ]),
    ],
  };
}
