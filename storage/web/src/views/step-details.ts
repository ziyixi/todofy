/** The windows behind the strip: the writes, the second copies, the object scan and the restore drills. */
import { bars, chartBox, columns, monthDay, seriesColour } from '@ziyixi/ui-charts';
import { ObjectScan_State as Scan } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import type { BackupCopy } from '@ziyixi/proto/storage/ui/v1/history_pb';
import { el, kitButton, kitLink, type Child } from '@ziyixi/ui-dom';
import { api } from '../api.ts';
import { ago, bytes, duration, ms, num, percent, shortDay, when } from '../format.ts';
import {
  backupDay,
  drilled,
  GRID_DAYS,
  isCounted,
  isFresh,
  lastWrite,
  secondCopies,
  writtenOn,
  type Drilled,
  type NamespaceTotal,
} from '../model.ts';
import { drillReason, reasonOf } from '../names.ts';
import { heading, marked, note, notice, rows, type Detail, type Page } from '../page.ts';
import { copying, scanRunning, scanStopped, writing } from '../standing.ts';

/** The namespaces with the most bytes in `totals` by name, and what the rest add up to. */
const TOP = 5;

/** Bytes written by day, the largest apps apart. */
function stackedDays(page: Page, days: readonly string[], among?: ReadonlySet<string>): HTMLElement {
  const { history } = page.model;
  const names = among === undefined ? [...history.keys()] : [...history.keys()].filter((name) => among.has(name));
  const bytesOn = (name: string, day: string) => history.get(name)?.get(day)?.bytes ?? 0;
  const totals: NamespaceTotal[] = names
    .map((namespace) => ({ namespace, bytes: days.reduce((sum, day) => sum + bytesOn(namespace, day), 0) }))
    .filter((each) => each.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);
  const top = totals.length > TOP + 1 ? totals.slice(0, TOP) : totals;
  const rest = totals.slice(top.length);
  const known = (day: string) => names.some((name) => history.get(name)?.get(day)?.files != null);
  const values = (of: (day: string) => number) => days.map((day) => (known(day) ? of(day) : null));
  return chartBox(
    columns({
      label: '每天写入的大小，按应用',
      at: days.map(shortDay),
      series: [
        ...top.map(({ namespace }, index) => ({
          name: page.name(namespace),
          values: values((day) => bytesOn(namespace, day)),
          colour: seriesColour(index),
        })),
        ...(rest.length === 0
          ? []
          : [
              {
                name: `其他 ${rest.length} 个`,
                values: values((day) => rest.reduce((sum, each) => sum + bytesOn(each.namespace, day), 0)),
                colour: 'quiet' as const,
              },
            ]),
      ],
      format: bytes,
      height: 190,
      every: 2,
      pick: (index) => page.open(`day/${days[index] ?? ''}`),
    }),
  );
}

export function writeDetail(page: Page): Detail {
  const { days, history, today } = page.model;
  const { state, title, hint, way } = writing(page.model);
  const lead = way === undefined ? null : kitButton(way, () => page.open('space'), { size: 's' });
  const written = writtenOn(history, today);
  return {
    title: '各应用写入',
    body: [
      ...(title === undefined ? [] : [notice(state, title, hint ?? '', lead)]),
      stackedDays(page, days.slice(-GRID_DAYS)),
      ...(written === null
        ? [note('今天还没有写入。')]
        : [
            heading('今天'),
            chartBox(
              bars({
                label: '今天各应用写入的文件',
                columns: 2,
                parts: written.parts.map(({ namespace, record }) => ({
                  name: page.name(namespace),
                  value: record.files ?? 0,
                  text: `${num(record.files ?? 0)} 个`,
                  sub: bytes(record.bytes),
                  pick: () => page.open(`app/${namespace}`),
                })),
              }),
            ),
          ]),
    ],
  };
}

export function copiesDetail(page: Page): Detail {
  const { overview, days, history, now, firstCounted } = page.model;
  const copies = secondCopies(overview);
  const { state, title, hint } = copying(page.model);
  const late = isCounted(firstCounted, now) ? 'warn' : 'unknown';
  const line = (copy: BackupCopy): readonly [Child, ...Child[]] => {
    const last = lastWrite(history, copy.namespace);
    return [
      kitLink(page.name(copy.namespace), () => page.open(`app/${copy.namespace}`)),
      marked(isFresh(last, now) ? 'ok' : late, last === 0 ? '没有记录' : ago(last, now)),
    ];
  };
  return {
    title: '第二副本',
    body: [
      ...(title === undefined ? [] : [notice(state, title, hint ?? '')]),
      stackedDays(page, days.slice(-GRID_DAYS), new Set(copies.map((copy) => copy.namespace))),
      note('每个应用的备份都在 Dropbox 里再放一份；超过一天半没有新的就算晚了。'),
      rows(copies.map(line)),
    ],
  };
}

function scanWords(page: Page): Child {
  const { overview, now } = page.model;
  const scan = overview.objectScan;
  if (scan === undefined) return note('核对会逐页列出 Dropbox 里的文件并重新合计，只读，不改动任何文件。');
  const listed = `${num(scan.objectCount)} 个文件，${bytes(scan.totalBytes)}`;
  if (scan.state === Scan.SUCCEEDED)
    return rows([
      ['数出来', listed],
      ['完成', when(ms(scan.endTime), now)],
      ['用时', duration(ms(scan.startTime), ms(scan.endTime))],
    ]);
  if (scan.state === Scan.FAILED)
    return notice('warn', `没核对完：${reasonOf(scan.failureReason).title}`, `已经数了 ${listed}，结果不完整。`);
  if (scanStopped(scan, now))
    return notice(
      'warn',
      '核对中断了',
      `${when(ms(scan.updateTime), now)} 之后没有进展，已经数了 ${listed}，可以重新开始。`,
    );
  return note(`正在后台核对，已经数了 ${listed}（${num(scan.pageCount)} 页）。`);
}

export function scanDetail(page: Page): Detail {
  const { overview, now } = page.model;
  const scan = overview.objectScan;
  const running = scanRunning(scan, now);
  const start = kitButton(
    running ? '核对中…' : '重新核对',
    () => {
      start.disabled = true;
      void page.act(() => api.startObjectScan({ name: 'objectScan' }), '已在后台开始核对，点“看进度”看数到哪里了。');
    },
    { kind: 'tint' },
  );
  start.disabled = running || overview.settings?.connected !== true;
  // The page's own 刷新 is under this window.
  const progress = kitButton('看进度', () => {
    progress.disabled = true;
    // Read again, the window has a new button; after a failed read this one is still there.
    void page.again().finally(() => (progress.disabled = false));
  });
  const counted = [...(scan?.namespaces ?? [])].sort((a, b) => b.objectCount - a.objectCount);
  return {
    title: '核对',
    body: [
      ...(counted.length === 0
        ? []
        : [
            chartBox(
              bars({
                label: '各应用的文件数',
                columns: 2,
                parts: counted.map((each) => ({
                  name: page.name(each.namespace),
                  value: each.objectCount,
                  text: `${num(each.objectCount)} 个`,
                  sub: bytes(each.totalBytes),
                  pick: () => page.open(`app/${each.namespace}`),
                })),
              }),
            ),
          ]),
      scanWords(page),
      note('把 Dropbox 里实际有的文件重新数一遍，用它校正每个应用的占用。'),
      el('div', { class: 'actions' }, start, running ? progress : null),
    ],
  };
}

const DRILL_WORDS: Readonly<Record<Drilled, string>> = {
  passed: '通过',
  failed: '没通过',
  waiting: '还没做过',
  elsewhere: '由应用自己做',
};

const DRILL_STATES = { passed: 'ok', failed: 'danger', waiting: 'unknown', elsewhere: 'idle' } as const;

export function drillsDetail(page: Page): Detail {
  const { overview } = page.model;
  const nameOf = (copy: BackupCopy) => page.name(copy.namespace === '' ? copy.app : copy.namespace);
  const checked = overview.copies
    .filter((copy) => copy.checkedBytes > 0)
    .sort((a, b) => b.checkedBytes - a.checkedBytes);
  const line = (copy: BackupCopy): readonly [Child, ...Child[]] => {
    const how = drilled(copy);
    const day = backupDay(copy.provenBackup);
    const amounts = [
      copy.tableCount > 0 ? `${num(copy.tableCount)} 张表` : '',
      copy.rowCount > 0 ? `${num(copy.rowCount)} 行` : '',
      copy.fileCount > 0 ? `${num(copy.fileCount)} 个文件` : '',
    ].filter((part) => part !== '');
    const why = how === 'failed' ? `：${drillReason(copy.failureReason)}` : '';
    const time = ms(copy.drillTime);
    return [
      nameOf(copy),
      ...(amounts.length === 0 ? [] : [amounts.join('，')]),
      ...(day === '' ? [] : [`恢复的是 ${shortDay(day)} 那份`]),
      // A drill that found no backup yet has a time, but nothing was done then.
      marked(
        DRILL_STATES[how],
        `${time === 0 || how === 'waiting' ? '' : `${monthDay(time)} `}${DRILL_WORDS[how]}${why}`,
      ),
    ];
  };
  const total = checked.reduce((sum, copy) => sum + copy.checkedBytes, 0);
  return {
    title: '恢复演练',
    body: [
      ...(checked.length === 0
        ? []
        : [
            chartBox(
              bars({
                label: '每份副本恢复时检查的大小',
                columns: 2,
                parts: checked.map((copy) => ({
                  name: nameOf(copy),
                  value: copy.checkedBytes,
                  text: bytes(copy.checkedBytes),
                  sub: percent(copy.checkedBytes / total),
                })),
              }),
            ),
          ]),
      note('每个月把最新的副本真的恢复到一个临时地方，逐行对过再删掉。'),
      rows(overview.copies.map(line)),
    ],
  };
}
