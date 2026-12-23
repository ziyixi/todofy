/** One app's window: how large it grew, what was written each day, what its space holds, and the owner's two settings. */
import { bars, chartBox, columns } from '@ziyixi/ui-charts';
import {
  Namespace_Tier as Tier,
  NamespaceSchema,
  type CleanupBatch,
  type Namespace,
} from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { create } from '@ziyixi/proto/protobuf';
import { checkbox, el, kitLink, segmented, type Child } from '@ziyixi/ui-dom';
import { api } from '../api.ts';
import { ago, bytes, ms, num, percent, shortDay, utcDays, when } from '../format.ts';
import { backupDay, drilled, isFresh, lastWrite, requestsOf, type DayRecord } from '../model.ts';
import { AT_QUOTA, drillReason, folderName } from '../names.ts';
import { heading, marked, note, rows, type Detail, type Page } from '../page.ts';
import { batchLine } from './trash.ts';

const LONG_DAYS = 90;
const SHORTEST = 14;

const quotaOf = (page: Page, namespace: string): Namespace | undefined =>
  page.model.overview.quota?.namespaces.find((each) => each.name === `namespaces/${namespace}`);

/** The days from the first with a record on, at least two weeks of them. */
function span(own: ReadonlyMap<string, DayRecord>, now: number): string[] {
  const days = utcDays(now, LONG_DAYS);
  const first = days.findIndex((day) => own.has(day));
  return first < 0 ? days.slice(-SHORTEST) : days.slice(Math.min(first, LONG_DAYS - SHORTEST));
}

function growth(page: Page, namespace: string): Child[] {
  const own = page.longHistory(namespace);
  if (own === null) return [note('正在读取每天的记录…')];
  const days = span(own, page.model.now);
  const at = days.map(shortDay);
  const starts = days.map((day) => own.get(day)?.start ?? null);
  const kept = starts.filter((value) => value !== null).length;
  const written = days.map((day) => {
    const record = own.get(day);
    return record?.files == null ? null : record.bytes;
  });
  const every = days.length > 30 ? 7 : 2;
  return [
    heading('每天有多大'),
    kept === 0
      ? note('每天的大小刚开始记，明天起这里有曲线。')
      : chartBox(
          columns({
            label: '每天的大小',
            at,
            series: [{ name: '大小', values: starts }],
            format: bytes,
            every,
            height: 170,
          }),
        ),
    heading('每天写入'),
    chartBox(
      columns({
        label: '每天写入的大小',
        at,
        series: [{ name: '写入', values: written, colour: 3 }],
        format: bytes,
        every,
        height: 110,
        note: (index) => {
          const files = own.get(days[index] ?? '')?.files;
          return files == null ? undefined : `${num(files)} 个文件`;
        },
        pick: (index) => page.open(`copy/${namespace}/${days[index] ?? ''}`),
      }),
    ),
  ];
}

function contents(page: Page, namespace: string): Child[] {
  const scan = page.model.overview.objectScan;
  const own = scan?.namespaces.find((each) => each.namespace === namespace);
  if (own === undefined || own.folders.length === 0) return [];
  return [
    heading('里面是什么'),
    chartBox(
      bars({
        label: '各个文件夹的大小',
        parts: own.folders.map((folder) => ({
          name: folderName(folder.folder),
          value: folder.totalBytes,
          text: bytes(folder.totalBytes),
          sub: `${num(folder.objectCount)} 个`,
          ...(folder.recentBytes > 0 ? { rows: [{ name: '最近 7 天', value: `+${bytes(folder.recentBytes)}` }] } : {}),
        })),
      }),
    ),
  ];
}

/** What the restore drill says of the app's copy; none for a namespace that is no copy. */
function proof(page: Page, namespace: string): (readonly [Child, ...Child[]])[] {
  const { overview, now, history } = page.model;
  const copy = overview.copies.find((each) => each.namespace === namespace);
  if (copy === undefined) return [];
  const last = lastWrite(history, namespace);
  const arrived = marked(last > 0 && isFresh(last, now) ? 'ok' : 'warn', last === 0 ? '没有记录' : ago(last, now));
  const day = backupDay(copy.provenBackup);
  const proven = day === '' ? '' : `，恢复的是 ${shortDay(day)} 那份`;
  const said = {
    passed: () => marked('ok', `${when(ms(copy.lastPassTime), now)} 通过${proven}`),
    failed: () => marked('danger', `${when(ms(copy.drillTime), now)} 没通过：${drillReason(copy.failureReason)}`),
    waiting: () => marked('unknown', '还没做过'),
    elsewhere: () => marked('idle', '由应用自己做'),
  }[drilled(copy)]();
  return [
    ['最近一份副本', arrived],
    ['恢复演练', said],
  ];
}

function facts(page: Page, namespace: string): HTMLElement {
  const { overview, used, today } = page.model;
  const held = quotaOf(page, namespace)?.usedBytes ?? 0;
  const part = used === 0 ? 0 : held / used;
  const scanned = overview.objectScan?.namespaces.find((each) => each.namespace === namespace);
  const week = requestsOf(overview.usage.filter((count) => count.namespace === namespace && count.day <= today));
  return rows([
    ['现在占用', `${bytes(held)}，${part > 0 && part < 0.01 ? '不到全部的 1%' : `占全部的 ${percent(part)}`}`],
    ...(scanned === undefined ? [] : [['文件', `${num(scanned.objectCount)} 个`] as const]),
    ...proof(page, namespace),
    ...(week.failed + week.limited === 0
      ? []
      : [['14 天里没成功的请求', `${num(week.failed + week.limited)} 次`] as const]),
  ]);
}

/** Whether the app keeps writing once the quota is full, and whether its own cleanup lists may delete. */
function settings(page: Page, namespace: string): Child[] {
  const own = quotaOf(page, namespace);
  const tier = own?.tier === Tier.A ? Tier.A : Tier.B;
  const name = `namespaces/${namespace}`;
  const title = page.name(namespace);
  const update = (value: Partial<Pick<Namespace, 'tier' | 'cleanupEnabled'>>, path: string, done: string) =>
    void page.act(
      () =>
        api.updateNamespace({
          namespace: create(NamespaceSchema, { name, tier, ...value }),
          updateMask: { paths: [path] },
        }),
      done,
    );
  return [
    heading('设置'),
    el(
      'div',
      { class: 'setting' },
      el('span', {}, '额度满了以后'),
      segmented(
        '额度满了以后',
        [
          [Tier.A, AT_QUOTA.on],
          [Tier.B, AT_QUOTA.off],
        ],
        tier,
        (value) =>
          update({ tier: value }, 'tier', `“${title}”额度满了以后${AT_QUOTA[value === Tier.A ? 'on' : 'off']}。`),
      ),
    ),
    checkbox({
      checked: own?.cleanupEnabled === true,
      text: '允许按应用列的清单清理旧文件（先进回收站 14 天）',
      onChange: (checked) =>
        update({ cleanupEnabled: checked }, 'cleanup_enabled', `“${title}”的清理已${checked ? '打开' : '关闭'}。`),
    }),
  ];
}

function keys(page: Page, namespace: string): Child[] {
  const own = page.model.overview.clients.filter((client) => client.namespace === namespace);
  if (own.length === 0) return [];
  return [
    heading('谁能读写'),
    rows(
      own.map((client) => [
        kitLink(client.label, () => page.open(`key/${client.name.slice('clients/'.length)}`)),
        ms(client.lastUseTime) === 0 ? '还没用过' : `${ago(ms(client.lastUseTime), page.model.now)}用过`,
      ]),
    ),
  ];
}

function cleanups(page: Page, batches: readonly CleanupBatch[]): Child[] {
  return batches.length === 0
    ? []
    : [heading('最近的清理'), rows(batches.slice(0, 3).map((batch) => batchLine(page, batch)))];
}

export function appDetail(page: Page, namespace: string): Detail {
  const batches = page.model.overview.cleanupBatches.filter((batch) => batch.namespace === namespace);
  return {
    title: page.name(namespace),
    body: [
      ...growth(page, namespace),
      facts(page, namespace),
      ...contents(page, namespace),
      ...cleanups(page, batches),
      ...keys(page, namespace),
      ...settings(page, namespace),
    ],
  };
}

/** Every namespace, the largest first. */
export function appsDetail(page: Page): Detail {
  const { totals, used } = page.model;
  return {
    title: '所有应用占用的空间',
    body: [
      chartBox(
        bars({
          label: '各应用占用的空间',
          columns: 2,
          parts: totals.map((each) => ({
            name: page.name(each.namespace),
            value: each.bytes,
            text: bytes(each.bytes),
            sub: percent(used === 0 ? 0 : each.bytes / used),
            pick: () => page.open(`app/${each.namespace}`),
          })),
        }),
      ),
    ],
  };
}
