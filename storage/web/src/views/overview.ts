/** The first screen: the facts, how each step stands, where the space goes, the copies, the days and the room left. */
import {
  board,
  chartBox,
  columns,
  facts,
  figure,
  legend,
  matrix,
  panel,
  ring,
  spark,
  steps,
  type Share,
} from '@ziyixi/ui-charts';
import { DropboxSpace_State as Space } from '@ziyixi/proto/storage/ui/v1/overview_pb';
import { kitButton } from '@ziyixi/ui-dom';
import { ago, bytes, dayTurns, dropboxTb, GB, ms, num, percent, signed, utcDay } from '../format.ts';
import { copyCell, GRID_DAYS, runway, secondCopies, weekGrowth, writtenOn, type Model } from '../model.ts';
import type { Page } from '../page.ts';
import { copying, drills, scanning, trash, writing } from '../standing.ts';

/** Namespaces the ring names; the rest are one slice. */
const NAMED = 6;

function factsLine({ overview, now, used, limit }: Model): HTMLElement {
  const { space, objectScan, settings } = overview;
  const observed = space?.state === Space.OBSERVED;
  const success = ms(settings?.lastSuccessTime);
  return facts([
    {
      name: 'Dropbox',
      value: observed ? `${dropboxTb(space.usedBytes)} / ${dropboxTb(space.allocatedBytes)} TB` : '读不到',
    },
    { name: '备份额度', value: `${(used / GB).toFixed(0)} / ${(limit / GB).toFixed(0)} GB` },
    { name: '文件', value: objectScan === undefined ? '还没数过' : `${num(objectScan.objectCount)} 个` },
    { name: '最近成功', value: success === 0 ? '还没有' : ago(success, now) },
  ]);
}

export function spaceShares(page: Page): Share[] {
  const { totals, used, history, days } = page.model;
  const share = (value: number) => percent(used === 0 ? 0 : value / used);
  const grown = (namespace: string, value: number) => {
    const week = weekGrowth(
      days.map((day) => history.get(namespace)?.get(day)?.start ?? null),
      value,
    );
    return week === null ? '' : `，本周 ${signed(week)}`;
  };
  const named = totals.length > NAMED + 1 ? totals.slice(0, NAMED) : totals;
  const parts: Share[] = named.map((each) => ({
    name: page.name(each.namespace),
    value: each.bytes,
    text: bytes(each.bytes),
    sub: `${share(each.bytes)}${grown(each.namespace, each.bytes)}`,
    pick: () => page.open(`app/${each.namespace}`),
  }));
  const rest = totals.slice(named.length);
  if (rest.length === 0) return parts;
  const left = rest.reduce((sum, each) => sum + each.bytes, 0);
  return [
    ...parts,
    {
      name: `其他 ${rest.length} 个`,
      value: left,
      text: bytes(left),
      sub: share(left),
      colour: 'quiet',
      pick: () => page.open('apps'),
    },
  ];
}

function spacePanel(page: Page): HTMLElement {
  const { opening, used, limit } = page.model;
  const grown = weekGrowth(opening, used);
  const lines = [`额度 ${bytes(limit)}`];
  if (grown !== null) lines.push(`本周 ${signed(grown)}`);
  return panel(
    {
      title: '空间用在哪',
      span: 7,
      aside: kitButton('额度和连接', () => page.open('space'), { size: 's' }),
    },
    chartBox(
      ring({ label: '各应用占用的空间', columns: 1, parts: spaceShares(page), centre: { value: bytes(used), lines } }),
    ),
  );
}

function copiesPanel(page: Page): HTMLElement {
  const { overview, days, labels, history, now, firstCounted } = page.model;
  const copies = secondCopies(overview);
  const shown = days.slice(-GRID_DAYS);
  return panel(
    {
      title: '第二副本',
      note: `每个应用每天一格，每天 ${dayTurns(now)} 换日`,
      span: 5,
      aside: legend([
        { name: '重试后成功', colour: 'warn' },
        { name: '没写成', colour: 'danger' },
        { name: '没有写入', colour: 'quiet' },
      ]),
    },
    chartBox(
      matrix({
        label: '每个应用每天的第二副本',
        at: labels.slice(-GRID_DAYS),
        rowHeight: 20,
        rows: copies.map((copy) => ({
          name: page.name(copy.namespace),
          cells: shown.map((day) => copyCell(history.get(copy.namespace)?.get(day), day, now, firstCounted)),
          pickName: () => page.open(`app/${copy.namespace}`),
        })),
        pick: (row, column) => page.open(`copy/${copies[row]?.namespace ?? ''}/${shown[column] ?? ''}`),
      }),
    ),
  );
}

/** What all apps wrote each day; the days before everything was counted stand apart. */
export function writtenColumns(page: Page, height: number, selected?: string): HTMLElement {
  const { days, labels, history, firstCounted } = page.model;
  const written = days.map((day) => writtenOn(history, day));
  const counted = (day: string) => firstCounted !== '' && day >= firstCounted;
  const at = (whole: boolean) =>
    days.map((day, index) => {
      const own = written[index] ?? null;
      return counted(day) === whole ? (own?.bytes ?? (whole ? 0 : null)) : null;
    });
  const partly = at(false).some((value) => value !== null);
  const index = selected === undefined ? -1 : days.indexOf(selected);
  return chartBox(
    columns({
      label: '每天写入的大小',
      at: labels,
      series: [
        { name: '写入', values: at(true) },
        ...(partly ? [{ name: '只记了一部分', values: at(false), colour: 'quiet' as const }] : []),
      ],
      height,
      every: 3,
      format: bytes,
      note: (column) => {
        const own = written[column];
        if (own === null || own === undefined) return undefined;
        const failed = own.failures === 0 ? '' : `，${own.failures} 次没写成`;
        return `${num(own.files)} 个文件${failed}`;
      },
      pick: (column) => page.open(`day/${days[column] ?? ''}`),
      ...(index < 0 ? {} : { selected: index }),
    }),
  );
}

function writtenPanel(page: Page): HTMLElement {
  const { firstCounted, days, labels } = page.model;
  const since = days.indexOf(firstCounted);
  return panel(
    {
      title: '每天写入',
      note: since > 0 ? `${labels[since] ?? ''} 起每次写入都记，之前只记了一部分` : '所有应用加起来',
      span: 8,
    },
    writtenColumns(page, 150),
  );
}

function runwayFigure(page: Page): HTMLElement {
  const { opening, used, limit, labels, now } = page.model;
  const left = runway(opening, used, limit);
  // The line ends at what is held now, not at what today began with.
  const values = [...opening.slice(0, -1), used];
  return figure(
    {
      title: '空间还够多久',
      number: left.number,
      ...(left.unit === '' ? {} : { unit: left.unit }),
      sub: left.sub,
      span: 4,
    },
    chartBox(
      spark({
        label: '每天的总大小',
        at: [...labels.slice(0, -1), `${labels.at(-1) ?? utcDay(now)} 现在`],
        values,
        height: 60,
        format: bytes,
        pick: () => page.open('space'),
      }),
    ),
  );
}

export function overviewPage(page: Page): HTMLElement[] {
  const { model } = page;
  const step = (name: string, hash: string, { state, text }: ReturnType<typeof writing>) => ({
    name,
    state,
    text,
    pick: () => page.open(`step/${hash}`),
  });
  return [
    factsLine(model),
    steps('写入到恢复的每一步', [
      step('各应用写入', 'write', writing(model)),
      step('第二副本', 'copies', copying(model)),
      step('核对', 'scan', scanning(model)),
      step('回收站', 'trash', trash(model)),
      step('恢复演练', 'drills', drills(model)),
    ]),
    board(spacePanel(page), copiesPanel(page)),
    board(writtenPanel(page), runwayFigure(page)),
  ];
}
