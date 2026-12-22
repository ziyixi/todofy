/** A page about many records over time, put together from the shared parts, and the list beside a page about one of many. */
import {
  bars,
  columns,
  DAY,
  dayWords,
  history,
  HOUR,
  rangeOf,
  rangeSpan,
  type HistoryBins,
  type RecordGroup,
  type RecordRow,
  type Span,
} from '@ziyixi/ui-charts';
import { Board, Chart, Detail, Facts, Legend, Panel, Rail, RangeBar, Records } from '@ziyixi/ui-charts/react';
import { Button } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import { sequence } from './chartData.ts';

interface Call {
  readonly id: string;
  readonly at: number;
  readonly who: string;
  readonly about: string;
  readonly model: string;
  readonly seconds: number;
  readonly cents: number;
  readonly failed: boolean;
}

const NOW = Date.now();
const KEPT = 90;
const CALLERS = ['每日简报', '邮件摘要', '网页监视'] as const;
const ABOUT = ['整理昨天的来信', '给一篇文章写摘要', '看一处网页有没有变', '挑出要看的几条', '给一封信分级'];
const MODELS = ['大模型', '小模型'];

/** Made up when the page opens: ninety days, busier on weekdays. */
const CALLS: readonly Call[] = (() => {
  const next = sequence(20261211);
  const pick = <T,>(items: readonly T[]) => items[Math.floor(next() * items.length)] as T;
  const start = rangeSpan(`${KEPT}d`, NOW)?.[0] ?? NOW;
  const made: Call[] = [];
  for (let day = 0; day < KEPT; day += 1) {
    const many = Math.round((new Date(start + day * DAY).getDay() % 6 === 0 ? 5 : 14) * (0.5 + next()));
    for (let index = 0; index < many; index += 1) {
      const at = start + day * DAY + Math.floor((6 + next() * 16) * HOUR);
      if (at > NOW) continue;
      made.push({
        ...{ id: `${day}-${index}`, at, who: pick(CALLERS), about: pick(ABOUT), model: pick(MODELS) },
        ...{ seconds: 0.6 + next() ** 3 * 24, cents: next() ** 2 * 6, failed: next() > 0.96 },
      });
    }
  }
  return made.sort((a, b) => b.at - a.at);
})();

const COLOURS = [1, 4, 3] as const;

function binned(calls: readonly Call[], from: number, size: number, bins: number): HistoryBins {
  const at = Array.from({ length: bins }, (_, index) =>
    size === DAY ? (rangeSpan(`${bins - index}d`, NOW)?.[0] ?? 0) : from + index * size,
  );
  const to = size === DAY ? (rangeSpan('1d', NOW)?.[1] ?? NOW) : from + bins * size;
  const place = (ms: number) => at.findLastIndex((start) => start <= ms);
  const series = CALLERS.map((name, index) => {
    const values = at.map(() => 0);
    for (const call of calls) if (call.who === name && call.at >= from && call.at < to) values[place(call.at)]! += 1;
    return { name, values, colour: COLOURS[index] ?? 7 };
  });
  return { at, to, series };
}

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 5);

/** The calls of the shown time by day, newest first. */
function byDay(calls: readonly Call[], open: (call: Call) => void): RecordGroup[] {
  const slowest = Math.max(...calls.map((call) => call.seconds), 1);
  const groups = new Map<string, Call[]>();
  for (const call of calls) groups.set(dayWords(call.at), [...(groups.get(dayWords(call.at)) ?? []), call]);
  const row = (call: Call): RecordRow => ({
    id: call.id,
    time: clock(call.at),
    state: call.failed ? 'danger' : 'ok',
    name: call.who,
    text: call.about,
    kind: call.model,
    size: call.seconds / slowest,
    figures: [`${call.seconds.toFixed(1)} 秒`, `$${(call.cents / 100).toFixed(3)}`],
    pick: () => open(call),
  });
  return [...groups].map(([title, day]) => ({ title, note: `${day.length} 次`, rows: day.map(row) }));
}

function CallDetail({ call }: { call: Call }) {
  const steps = useMemo(
    () =>
      bars({
        label: '时间花在哪',
        parts: [
          { name: '排队', value: call.seconds * 0.1, text: `${(call.seconds * 0.1).toFixed(1)} 秒` },
          { name: '模型在写', value: call.seconds * 0.8, text: `${(call.seconds * 0.8).toFixed(1)} 秒` },
          { name: '存下结果', value: call.seconds * 0.1, text: `${(call.seconds * 0.1).toFixed(1)} 秒` },
        ],
      }),
    [call],
  );
  const others = useMemo(() => {
    const same = CALLS.filter((each) => each.who === call.who).slice(0, 30);
    return columns({
      label: '最近 30 次用时',
      at: same.map((each) => clock(each.at)).reverse(),
      series: [{ name: '秒', values: same.map((each) => each.seconds).reverse() }],
      height: 120,
    });
  }, [call]);
  return (
    <>
      <p className="pc-detail-lead">
        {call.about}，用的是{call.model}，{call.failed ? '没有成功' : '成功'}。
      </p>
      <Chart drawing={steps} />
      <h3>{call.who}最近 30 次用时（秒）</h3>
      <Chart drawing={others} />
    </>
  );
}

const PAGE = 14;

export function ManyRecords() {
  const [range, setRange] = useState('30d');
  const [opened, setOpened] = useState<Call | null>(null);
  const [shown, setShown] = useState(PAGE);
  const span = useMemo(() => rangeSpan(range, NOW), [range]);
  const chart = useMemo(() => {
    const short: Span | null = span !== null && span[1] - span[0] <= 2 * DAY ? span : null;
    return history({
      label: '每天多少次',
      ...binned(CALLS, rangeSpan(`${KEPT}d`, NOW)?.[0] ?? 0, DAY, KEPT),
      window: span,
      onWindow: (next) => {
        setShown(PAGE);
        setRange(rangeOf(next));
      },
      ...(short === null ? {} : { detail: binned(CALLS, short[0], HOUR, Math.round((short[1] - short[0]) / HOUR)) }),
    });
  }, [span]);
  const found = CALLS.filter((call) => span === null || (call.at >= span[0] && call.at < span[1]));
  const failed = found.filter((call) => call.failed).length;
  return (
    <>
      <section className="section" aria-label="很多条记录">
        <p className="section-lead">
          请求、来信、投递这类越积越多的记录都用这一套：先选时间，图上看多少，再一行一条往下看，点一条看它自己。拖图下面那条窄带的两边改长短，拖中间整段移动，点一根柱子只看那一天。
        </p>
        <Facts
          items={[
            { name: '这段时间', value: `${found.length} 次` },
            { name: '没有成功', value: `${failed} 次` },
          ]}
        />
        <Board>
          <Panel
            title="每天多少次"
            aside={<Legend items={CALLERS.map((name, index) => ({ name, colour: COLOURS[index] ?? 7 }))} />}
          >
            <div className="record-range">
              <RangeBar
                range={range}
                now={NOW}
                note={`${found.length} 次`}
                onRange={(next) => {
                  setShown(PAGE);
                  setRange(next);
                }}
              />
            </div>
            <Chart drawing={chart} />
          </Panel>
          <Panel title="每一次">
            <Records label="每一次" figures={['用时', '费用']} groups={byDay(found.slice(0, shown), setOpened)} />
            {shown < found.length && (
              <div className="record-more">
                <Button onClick={() => setShown(shown + 30)}>再看 30 次</Button>
              </div>
            )}
          </Panel>
        </Board>
      </section>
      <section className="section" aria-label="在很多个里换着看">
        <h2 className="section-title">在很多个里换着看</h2>
        <p className="section-lead">
          应用、来源这类一个一个看的，左边一列窄名单，右边是选中的那一个，不铺成一片方块。窄屏上名单变成一个选择框。
        </p>
        <div className="pc-railed">
          <Rail
            label="看哪个应用"
            current="mail"
            all={{ name: '全部', href: '#/foundations/records' }}
            groups={[
              {
                name: '邮件',
                items: [
                  { id: 'mail', name: '收件', href: '#/foundations/records', state: 'ok' },
                  { id: 'sort', name: '分拣', href: '#/foundations/records', state: 'warn', text: '2 件' },
                ],
              },
              {
                name: '信息',
                items: [
                  { id: 'news', name: '每日简报', href: '#/foundations/records', state: 'ok' },
                  { id: 'watch', name: '网页监视', href: '#/foundations/records', state: 'idle' },
                ],
              },
            ]}
          />
          <Panel title="收件" note="选中的那一个的图和细节放在这里">
            <Chart drawing={chart} />
          </Panel>
        </div>
      </section>
      {opened !== null && (
        <Detail title={`${opened.who}，${dayWords(opened.at)} ${clock(opened.at)}`} onClose={() => setOpened(null)}>
          <CallDetail call={opened} />
        </Detail>
      )}
    </>
  );
}
