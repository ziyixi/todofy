/** One day's windows: what every app wrote, and one app's copy on that day beside its other days. */
import { bars, chartBox, columns } from '@ziyixi/ui-charts';
import { el, kitLink } from '@ziyixi/ui-dom';
import { bytes, dayHours, num, shortDay, when } from '../format.ts';
import { backupDay, copyCell, GRID_DAYS, writtenOn, type DayRecord } from '../model.ts';
import { marked, note, rows, type Detail, type Page } from '../page.ts';
import { writtenColumns } from './overview.ts';

/** Whether every write of the day failed. */
const failedOnly = ({ files, failures }: DayRecord): boolean => failures > 0 && (files ?? 0) === 0;

export function dayDetail(page: Page, day: string): Detail {
  const written = writtenOn(page.model.history, day);
  return {
    title: `${shortDay(day)} 写入了什么`,
    body: [
      writtenColumns(page, 150, day),
      written === null
        ? note('这一天没有记录。')
        : chartBox(
            bars({
              label: `${shortDay(day)} 各应用写入的大小`,
              columns: 2,
              parts: written.parts.map(({ namespace, record }) => ({
                name: page.name(namespace),
                value: record.bytes,
                text: bytes(record.bytes),
                ...(failedOnly(record)
                  ? { sub: `没写成 ${record.failures} 次`, colour: 'danger' as const }
                  : { sub: `${num(record.files ?? 0)} 个` }),
                ...(record.failures > 0 && !failedOnly(record)
                  ? { rows: [{ name: '没写成', value: `${record.failures} 次` }] }
                  : {}),
                pick: () => page.open(`copy/${namespace}/${day}`),
              })),
            }),
          ),
    ],
  };
}

export function copyDetail(page: Page, namespace: string, day: string): Detail {
  const { overview, days, labels, history, now, firstCounted } = page.model;
  const own = history.get(namespace);
  const record = own?.get(day) ?? page.longHistory(namespace)?.get(day);
  // A day picked in a longer chart is shown with the days before it.
  const recent = days.slice(-GRID_DAYS);
  const cell = copyCell(record, day, now, firstCounted);
  const copy = overview.copies.find((each) => each.namespace === namespace);
  const proven = copy !== undefined && backupDay(copy.provenBackup) === day;
  // When nothing was written that day its cell says so, and nothing went through later.
  const retried = record === undefined || failedOnly(record) ? 0 : record.failures;
  return {
    title: `${page.name(namespace)}，${shortDay(day)}`,
    body: [
      chartBox(
        columns({
          label: `${page.name(namespace)}每天写入的大小`,
          at: labels.slice(-GRID_DAYS),
          series: [
            {
              name: '写入',
              values: recent.map((each) => (own?.get(each)?.files == null ? null : (own.get(each)?.bytes ?? null))),
            },
          ],
          format: bytes,
          height: 170,
          every: 2,
          pick: (index) => page.open(`copy/${namespace}/${recent[index] ?? day}`),
          ...(recent.includes(day) ? { selected: recent.indexOf(day) } : {}),
        }),
      ),
      rows([
        ['这一天', marked(cell.state, cell.text)],
        ['从几点到几点', dayHours(day)],
        ...(record !== undefined && record.last > 0 ? [['最后写入', when(record.last, now)] as const] : []),
        ...(retried > 0 ? [['没写成，之后重试', `${retried} 次`] as const] : []),
        ...(proven ? [['恢复演练', marked('ok', '演练恢复的就是这一份，内容完整')] as const] : []),
      ]),
      el(
        'p',
        { class: 'detail-more' },
        kitLink(`看${page.name(namespace)}占了多少空间`, () => page.open(`app/${namespace}`)),
      ),
    ],
  };
}
