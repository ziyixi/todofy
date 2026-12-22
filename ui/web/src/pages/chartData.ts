/** Made-up numbers for the chart pages, the same on every visit. */
import {
  ring,
  type Colour,
  type FlowLink,
  type FlowStop,
  type MapRoute,
  type MapStop,
  type MatrixCell,
  type TimelineLane,
} from '@ziyixi/ui-charts';

/** A fixed sequence between 0 and 1, so the page never changes by itself. */
export function sequence(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
}

export const NOW = Date.UTC(2026, 11, 11, 20, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The last `count` days as 12/11, oldest first. */
export function days(count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    const date = new Date(NOW - (count - 1 - index) * DAY);
    return `${date.getUTCMonth() + 1}/${date.getUTCDate()}`;
  });
}

export const LEVELS = [
  { name: '马上看', colour: 4 },
  { name: '今天看', colour: 3 },
  { name: '周末看', colour: 1 },
  { name: '留作参考', colour: 7 },
] as const satisfies readonly { name: string; colour: Colour }[];

const next = sequence(21);
/** Letters a day by level, 28 days. */
export const LETTERS = LEVELS.map(({ name, colour }, level) => ({
  name,
  colour,
  values: days(28)
    .map(
      (_, index) =>
        Math.round([1 + next() * 3, 5 + next() * 7, 10 + next() * 9, 20 + next() * 18][level] ?? 0) *
        (index % 7 > 4 ? 0.5 : 1),
    )
    .map(Math.round),
}));

export const STOPS: readonly FlowStop[] = [
  { id: 'in', name: '到信', column: 0 },
  { id: 'rule', name: '规则直接定', column: 1 },
  { id: 'model', name: '模型判断', column: 1 },
  ...LEVELS.map(({ name, colour }, index) => ({ id: `p${index}`, name, colour, column: 2 })),
  { id: 'inbox', name: '收件箱', column: 3 },
  { id: 'archive', name: '归档', column: 3 },
];

export const LINKS: readonly FlowLink[] = [
  { from: 'in', to: 'rule', value: 24 },
  { from: 'in', to: 'model', value: 41 },
  { from: 'rule', to: 'p2', value: 5 },
  { from: 'rule', to: 'p3', value: 19 },
  { from: 'model', to: 'p0', value: 3 },
  { from: 'model', to: 'p1', value: 9 },
  { from: 'model', to: 'p2', value: 10 },
  { from: 'model', to: 'p3', value: 19 },
  { from: 'p0', to: 'inbox', value: 3 },
  { from: 'p1', to: 'inbox', value: 4 },
  { from: 'p1', to: 'archive', value: 5 },
  { from: 'p2', to: 'archive', value: 15 },
  { from: 'p3', to: 'archive', value: 38 },
];

/** A made-up kitchen: what comes in, who works on it, what goes out. */
export const MAP_STOPS: readonly MapStop[] = [
  { id: 'phone', name: '电话', text: '', column: 0, row: 0 },
  { id: 'door', name: '门口', text: '', column: 0, row: 1.5 },
  { id: 'market', name: '菜场', text: '', column: 0, row: 3 },
  { id: 'orders', name: '点单', text: '86 单', column: 1, row: 0.75, state: 'ok', word: '正常' },
  { id: 'store', name: '库房', text: '40 样', column: 1, row: 3, state: 'warn', word: '快用完了' },
  { id: 'stove', name: '灶台', text: '212 道', column: 2, row: 1, state: 'ok', word: '正常' },
  { id: 'oven', name: '烤箱', text: '今天没开', column: 2, row: 2.5, state: 'danger', word: '坏了' },
  { id: 'table', name: '上桌', text: '198 道', column: 3, row: 0.5, state: 'ok', word: '正常' },
  { id: 'rider', name: '外送', text: '14 单', column: 3, row: 2, state: 'ok', word: '正常' },
];

export const MAP_ROUTES: readonly MapRoute[] = [
  { from: 'phone', to: 'orders', width: 4, text: '21 单', busy: 0.4 },
  { from: 'door', to: 'orders', width: 7, text: '65 单', busy: 0.7 },
  { from: 'market', to: 'store', width: 5, text: '40 样', busy: 0.4 },
  { from: 'orders', to: 'stove', width: 8, text: '86 单', busy: 0.8 },
  { from: 'store', to: 'stove', width: 5, text: '31 样', busy: 0.4 },
  { from: 'store', to: 'oven', width: 2, text: '0 样', busy: 0 },
  { from: 'stove', to: 'table', width: 9, text: '198 道', busy: 1 },
  { from: 'stove', to: 'rider', width: 4, text: '14 单', busy: 0.3 },
  { from: 'oven', to: 'rider', width: 2, text: '0 道', busy: 0 },
];

const load = sequence(7);
export const MOMENTS = Array.from({ length: 97 }, (_, index) => NOW - (96 - index) * (HOUR / 4));
const busy = (index: number) => (index > 30 && index < 36 ? 38 : index > 60 && index < 68 ? 24 : 0);
export const CPU = MOMENTS.map((_, index) => Math.round(11 + load() * 9 + busy(index)));
export const MEMORY = MOMENTS.map((_, index) => Math.round(39 + load() * 3 + busy(index) / 4));

const at = (hours: number) => NOW - 24 * HOUR + hours * HOUR;

export function lanes(pick?: (name: string) => void): TimelineLane[] {
  const run = (name: string, from: number, to: number, colour: Colour, text: string) => ({
    from: at(from),
    to: at(to),
    colour,
    tip: { title: name, rows: [{ name: '', value: text }] },
    ...(pick === undefined ? {} : { pick: () => pick(name) }),
  });
  return [
    {
      name: '采集',
      runs: [run('采集', 7.6, 8.9, 1, '1 小时 16 分，成功'), run('采集', 15.2, 16.8, 1, '1 小时 38 分，成功')],
    },
    { name: '简报', runs: [run('简报', 10, 10.5, 4, '29 分，成功')] },
    {
      name: '备份',
      runs: [run('备份', 5, 5, 5, '成功'), run('备份', 5.6, 5.6, 5, '成功'), run('备份', 19, 19, 5, '成功')],
    },
    {
      name: '发布',
      runs: [
        run('发布', 2, 2, 6, '成功'),
        { ...run('发布', 13, 13, 'warn', '重试后成功'), shape: 'diamond' },
        run('发布', 21.4, 21.4, 6, '成功'),
      ],
    },
  ];
}

const cell = (row: number, column: number): MatrixCell => {
  if (row === 2 && column === 4) return { state: 'danger', text: '停了 40 分钟，自己恢复了' };
  if ((row === 1 && column === 9) || (row === 4 && column === 11)) return { state: 'warn', text: '重试后成功' };
  if (row === 5 && column < 3) return { state: 'unknown' };
  return row === 3 && column % 5 === 2 ? { state: 'idle' } : { state: 'ok' };
};

export const APPS = ['邮件', '每日简报', '服务器', '短链接', '浏览记录', '存储'];
export const STATUS = APPS.map((name, row) => ({ name, cells: days(14).map((_, column) => cell(row, column)) }));

const hour = sequence(5);
export const WEEK = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
export const HOURS = Array.from({ length: 24 }, (_, index) => String(index));
export const FIELD = WEEK.map((_, day) =>
  HOURS.map((_text, index) => {
    if (day === 6 && index > 15) return null;
    const base = index < 6 ? 0.1 : index < 9 ? 0.7 : index < 12 ? 1 : index < 18 ? 0.7 : 0.35;
    return Math.round(base * (day > 4 ? 0.4 : 1) * (2 + hour() * 8));
  }),
);

export const COSTS = [
  { name: '资料整理', value: 34.1, text: '$34.1', sub: '上限 $40', fill: 34.1 / 40 },
  { name: '邮件摘要', value: 11.8, text: '$11.8', sub: '上限 $15', fill: 11.8 / 15 },
  { name: '行情', value: 7.2, text: '$7.2', sub: '上限 $10', fill: 7.2 / 10 },
  { name: '邮件分拣', value: 4.6, text: '$4.6', sub: '上限 $8', fill: 4.6 / 8 },
  { name: '每日简报', value: 2.9, text: '$2.9', sub: '上限 $20', fill: 2.9 / 20 },
  { name: '其他', value: 1.4, text: '$1.4', sub: '上限 $7', fill: 1.4 / 7 },
] as const;

export const COST_RING = ring({
  label: '本月费用按用途',
  parts: COSTS,
  centre: { value: '$62.0', lines: ['上限 $100', '月底约 $91'] },
});

export const QUOTAS = [
  { name: '请求', value: 52, text: '5.2M / 10M', fill: 0.52, forecast: 0.78 },
  { name: '数据库写入', value: 41, text: '20.5M / 50M', fill: 0.41, forecast: 0.6 },
  { name: '对象请求', value: 63, text: '0.63M / 1M', fill: 0.63, forecast: 0.94 },
];

export const SENDERS = [
  { name: '快递通知', value: 212, text: '212' },
  { name: '代码仓库', value: 188, text: '188' },
  { name: '购物订单', value: 131, text: '131' },
];
