/** The charts (@ziyixi/ui-charts) with made-up numbers, and an overview page put together from them. */
import {
  bars,
  columns,
  count,
  flow,
  heat,
  matrix,
  spark,
  split,
  systemMap,
  timeline,
  type Drawing,
} from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Figure, Legend, Panel, Steps } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import { CodeBlock } from '../Example.tsx';
import {
  APPS,
  COST_RING,
  COSTS,
  CPU,
  days,
  FIELD,
  HOURS,
  lanes,
  LETTERS,
  LEVELS,
  LINKS,
  MAP_ROUTES,
  MAP_STOPS,
  MEMORY,
  MOMENTS,
  QUOTAS,
  SENDERS,
  STATUS,
  STOPS,
  WEEK,
} from './chartData.ts';

interface Kind {
  readonly id: string;
  readonly name: string;
  readonly use: string;
  readonly drawing: Drawing;
}

const START = MOMENTS[0] ?? 0;
const END = MOMENTS.at(-1) ?? 0;

const KINDS: readonly Kind[] = [
  {
    id: 'columns',
    name: '柱状 columns',
    use: '每天、每小时的数量，可以按类别叠起来，加一条上限虚线。没有记录的那天留一小段横线，不当成 0。',
    drawing: columns({
      label: '每天多少封',
      at: days(28),
      series: LETTERS,
      reference: { value: 50, name: '平时 50 封' },
    }),
  },
  {
    id: 'columns-cut',
    name: '有一天特别多',
    use: '一次导入会把别的天压成一条线。cut 让高出十倍以上的柱子在顶上断开，写明数字；figures 给每根柱子写上数。',
    drawing: columns({
      label: '每天新增多少条',
      at: days(14),
      series: [{ name: '条', values: [1372, 23028, 2228, 0, 9, 3, 5, 8, 19, 7, 4, 11, 6, 12] }],
      ...{ cut: true, figures: true },
    }),
  },
  {
    id: 'columns-cursor',
    name: '上下两个方向，加游标',
    use: '开始的往上，结束的往下，共用一条零线。拖动竖线（或用左右键）一格一格走，每到一格就告诉页面。',
    drawing: columns({
      label: '每年开始和结束的',
      at: Array.from({ length: 16 }, (_, index) => String(2011 + index)),
      series: [
        { name: '开始', values: [1, 0, 2, 1, 3, 2, 4, 3, 5, 6, 4, 7, 5, 8, 9, 6] },
        { name: '结束', values: [0, 0, 0, 1, 0, 1, 1, 0, 2, 1, 3, 1, 2, 1, 3, 2], colour: 7, down: true },
      ],
      cursor: { at: 12, label: '看哪一年', onMove: () => undefined },
    }),
  },
  {
    id: 'timeline',
    name: '时间轴 timeline',
    use: '上面是连续的数值，下面是谁在什么时候跑，共用一条时间轴。可以放大：点左下角的按钮、双指张开，或按住 ⌘ / ctrl 滚动。',
    drawing: timeline({
      label: '过去 24 小时的负载和任务',
      from: START,
      to: END,
      zoom: true,
      lines: {
        at: MOMENTS,
        max: 100,
        height: 150,
        format: (value) => `${count(value)}%`,
        series: [
          { name: '处理器', values: CPU, colour: 1, area: true },
          { name: '内存', values: MEMORY, colour: 3 },
        ],
      },
      lanes: lanes(),
    }),
  },
  {
    id: 'flow',
    name: '流向 flow',
    use: '一批东西从哪来、分到哪去，线的粗细是数量。指到一处，经过它的整条路亮起来。手机上可以左右滑。',
    drawing: flow({ label: '今天的信去了哪', stops: STOPS, links: LINKS, unit: ' 封', height: 250 }),
  },
  {
    id: 'map',
    name: '系统图 systemMap',
    use: '一个系统的各个部分、它们之间流过什么、现在好不好。点沿着线走，越密经过的越多；坏了的地方变红，连着它的线也停下。手机上可以左右滑。',
    drawing: systemMap({ label: '一家餐馆怎么转', stops: MAP_STOPS, routes: MAP_ROUTES }),
  },
  {
    id: 'matrix',
    name: '状态格 matrix',
    use: '每样东西每天一格。正常是淡色，出过事才是重色，一眼只看见不对的。',
    drawing: matrix({ label: '最近 14 天', at: days(14), rows: STATUS }),
  },
  {
    id: 'heat',
    name: '热力 heat',
    use: '一周里几点最多。只用一个颜色由浅到深；还没到的时间留空。',
    drawing: heat({ label: '几点到信', rows: WEEK, columns: HOURS, values: FIELD, unit: ' 封', height: 200 }),
  },
  {
    id: 'ring',
    name: '环图 ring',
    use: '一个总数由哪几部分组成，中间写总数，旁边逐条写数字。最多七种颜色，再多就并进“其他”。',
    drawing: COST_RING,
  },
  {
    id: 'bars',
    name: '条形 bars',
    use: '排名或用了多少。带一条短竖线时，它是照现在的速度到期末会到的位置，快满了变成琥珀色。',
    drawing: bars({ label: '每项额度用了多少', parts: QUOTAS }),
  },
  {
    id: 'split',
    name: '分段 split',
    use: '小卡片里的一条细线：几部分各占多少，一共到了上限的哪里。',
    drawing: split({ label: '本月费用', parts: COSTS, max: 100 }),
  },
  {
    id: 'spark',
    name: '小曲线 spark',
    use: '已经写了数字的小卡片，底下放一条走势，不画坐标。',
    drawing: spark({ label: '最近的处理器', at: MOMENTS.map((_, index) => `第 ${index + 1} 次`), values: CPU }),
  },
];

const CODE = `import '@ziyixi/ui-charts/charts.css';
import { columns } from '@ziyixi/ui-charts';
import { Chart } from '@ziyixi/ui-charts/react';

const drawing = useMemo(
  () => columns({ label: '每天多少封', at, series, pick: openDay }),
  [at, series],
);
<Chart drawing={drawing} />

// 没有 React 的页面
panel({ title: '每天多少封' }, chartBox(columns({ label: '每天多少封', at, series })));`;

export function Charts() {
  return (
    <>
      <section className="section" aria-label="图表的规则">
        <h2 className="section-title">规则</h2>
        <ul className="notes">
          <li>每个应用打开就是一张综合图，先看见系统现在怎么样；文字只补充图说不清的。</li>
          <li>指到哪里就说出那里的数字，点开看详情；详情也先放图。鼠标、手指、键盘做同样的事。</li>
          <li>Tab 进到一张图，方向键在图里走，回车点开。</li>
          <li>颜色只分类别；好坏用单独的一组颜色，并且同时换形状、写成字。</li>
          <li>没有记录就说没有记录，不画成 0。</li>
        </ul>
      </section>
      {KINDS.map((kind) => (
        <section className="section" aria-label={kind.name} key={kind.id}>
          <h2 className="section-title">{kind.name}</h2>
          <p className="section-lead">{kind.use}</p>
          <div className="pc-card chart-stage">
            <Chart drawing={kind.drawing} />
          </div>
        </section>
      ))}
      <section className="section" aria-label="怎么写">
        <h2 className="section-title">怎么写</h2>
        <CodeBlock code={CODE} label="图表的代码" />
      </section>
    </>
  );
}

type Opened = { kind: 'job'; name: string } | { kind: 'day'; index: number } | null;

function JobDetail({ name }: { name: string }) {
  const minutes = useMemo(
    () =>
      columns({
        label: '每次用时',
        at: days(14),
        series: [{ name: '分钟', values: [71, 68, 74, 70, 69, 66, 72, 98, 70, 67, 69, 73, 71, 76] }],
        format: (value) => `${value} 分`,
      }),
    [],
  );
  return (
    <>
      <p className="pc-detail-lead">{name}，最近一次用了 1 小时 16 分，成功。</p>
      <h3>最近 14 次用了多久</h3>
      <Chart drawing={minutes} />
      <h3>每一步</h3>
      <ul className="pc-detail-rows">
        <li>
          <span>读取</span>
          <span>12 分</span>
        </li>
        <li>
          <span>整理</span>
          <span>58 分</span>
        </li>
        <li>
          <span>保存</span>
          <span>6 分</span>
        </li>
      </ul>
    </>
  );
}

function DayDetail({ index, onPick }: { index: number; onPick: (index: number) => void }) {
  const month = useMemo(
    () => columns({ label: '最近 28 天', at: days(28), series: LETTERS, selected: index, pick: onPick }),
    [index, onPick],
  );
  const hours = useMemo(
    () =>
      columns({
        label: '几点到的',
        at: HOURS,
        series: [{ name: '封', values: FIELD[index % 7] ?? [] }],
        every: 6,
        height: 130,
      }),
    [index],
  );
  return (
    <>
      <p className="pc-detail-lead">点某一天，下面跟着变。</p>
      <Chart drawing={month} />
      <div className="pc-detail-columns">
        <div>
          <h3>几点到的</h3>
          <Chart drawing={hours} />
        </div>
        <div>
          <h3>谁写来的</h3>
          <Chart drawing={SENDER_BARS} />
        </div>
      </div>
    </>
  );
}

const SENDER_BARS = bars({ label: '谁写来的', parts: SENDERS });

/** A whole overview page at the size an app draws it, with details that open. */
export function Overviews() {
  const [opened, setOpened] = useState<Opened>(null);
  const day = useMemo(
    () =>
      timeline({
        label: '过去 24 小时',
        from: START,
        to: END,
        zoom: true,
        lines: {
          at: MOMENTS,
          max: 100,
          format: (value) => `${count(value)}%`,
          series: [
            { name: '处理器', values: CPU, colour: 1, area: true },
            { name: '内存', values: MEMORY, colour: 3 },
          ],
        },
        lanes: lanes((name) => setOpened({ kind: 'job', name })),
      }),
    [],
  );
  const status = useMemo(() => matrix({ label: '最近 14 天', at: days(14), rows: STATUS, rowHeight: 30 }), []);
  const letters = useMemo(
    () =>
      columns({
        label: '每天多少封',
        at: days(28),
        series: LETTERS,
        pick: (index) => setOpened({ kind: 'day', index }),
      }),
    [],
  );
  return (
    <>
      <section className="section" aria-label="总览页的样子">
        <p className="section-lead">
          一句事实，一条流程，一张大图，一排小图。桌面上一屏看完，手机上从上往下。下面是拼好的一页，图里的东西都可以点开。
        </p>
        <Facts
          items={[
            { name: '应用', value: String(APPS.length) },
            { name: '上次检查', value: '10 分钟前' },
            { name: '备份', value: '都在一天之内' },
          ]}
        />
        <Steps
          label="一封信经过的步骤"
          items={[
            { name: '收取', text: '65 封' },
            { name: '摘要', text: '中位 6 秒' },
            { name: '分拣', text: '5 封等下一批', state: 'idle' },
            { name: '归档', text: '2 封重试过', state: 'warn' },
          ]}
        />
        <Board>
          <Panel title="过去 24 小时" note="上面是负载，下面是谁在跑" span={8}>
            <Chart drawing={day} />
          </Panel>
          <Panel title="最近 14 天" note="每个应用每天一格" span={4}>
            <Chart drawing={status} />
          </Panel>
          <Panel title="每天多少封" note="点一天看那天的信" aside={<Legend items={LEVELS} />}>
            <Chart drawing={letters} />
          </Panel>
          <Figure title="本月费用" number="$62" unit="/ $100" sub="照现在的速度，月底约 $91" span={6}>
            <Chart drawing={SPLIT} />
          </Figure>
          <Figure title="处理器" number="18%" sub="最高 57%，上午采集的时候" span={6}>
            <Chart drawing={LOAD} />
          </Figure>
        </Board>
      </section>
      {opened === null ? null : (
        <Detail
          title={opened.kind === 'job' ? opened.name : `${days(28)[opened.index] ?? ''} 的信`}
          onClose={() => setOpened(null)}
        >
          {opened.kind === 'job' ? (
            <JobDetail name={opened.name} />
          ) : (
            <DayDetail index={opened.index} onPick={(index) => setOpened({ kind: 'day', index })} />
          )}
        </Detail>
      )}
    </>
  );
}

const SPLIT = split({ label: '本月费用', parts: COSTS, max: 100 });
const LOAD = spark({ label: '处理器', at: MOMENTS.map((_, index) => `第 ${index + 1} 次`), values: CPU });
