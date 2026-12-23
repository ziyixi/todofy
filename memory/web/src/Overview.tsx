/** The first screen: since when each memory holds, what they are about, and four small figures. */
import type { Memory } from '@ziyixi/proto/memory/ui/v1/memory_pb';
import type { MemoryUse } from '@ziyixi/proto/memory/ui/v1/memory_ui_service_pb';
import { bars, columns, fitText, monthDay, timeline } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Figure, Legend, Panel } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { chartStart, KIND_COLOURS, runOf } from './charts.ts';
import { timeWord } from './format.ts';
import {
  endingsOf,
  grouped,
  holding,
  idOf,
  KINDS,
  kindWord,
  readsOf,
  startOf,
  termsOf,
  topicsOf,
  weeksOf,
  writerWord,
  type Changes,
} from './model.ts';

/** How many lanes the big chart has: the memories that changed last. */
const LANES = 10;
const ROWS = 8;
const ENDINGS = 3;
/** Room for the present wording at the right edge of its lane. */
const NOTE_WIDTH = 150;
const SMALL = 84;

export interface OverviewProps {
  readonly memories: readonly Memory[];
  /** Every change, newest first. */
  readonly revisions: readonly Memory[];
  readonly changes: Changes;
  readonly uses: readonly MemoryUse[];
  readonly now: number;
  readonly open: (id: string) => void;
  readonly pickTopic: (topic: string) => void;
}

function TermsPanel({ memories, changes, now, open }: OverviewProps) {
  const held = useMemo(() => holding(memories), [memories]);
  const drawing = useMemo(() => {
    const lanes = held.slice(0, LANES).map((memory) => {
      const pick = () => open(idOf(memory));
      const runs = termsOf(memory, changes, now).map((term) => runOf(term, now, pick));
      return { name: memory.summary, note: fitText(memory.topic, NOTE_WIDTH, 11), pick, runs };
    });
    const from = chartStart(held.slice(0, LANES), changes, now);
    return timeline({ label: '每条记忆从哪天起算数', from, to: now, laneHeight: 30, lanes });
  }, [held, changes, now, open]);
  const legend = [
    ...KINDS.map((kind) => ({ name: kindWord(kind), colour: KIND_COLOURS[kind] })),
    { name: '以前的说法', colour: 'neutral' as const },
  ];
  return (
    <Panel
      title="记住了什么，从哪天起"
      note={held.length > LANES ? `最近变过的 ${String(LANES)} 条，全部在下面` : '点一条看它的来历，也在那里改'}
      span={8}
      aside={<Legend items={legend} />}
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

function TopicsPanel({ memories, pickTopic }: OverviewProps) {
  const topics = useMemo(() => topicsOf(memories.filter((memory) => holding([memory]).length > 0)), [memories]);
  const drawing = useMemo(
    () =>
      bars({
        label: '按主题',
        parts: topics.slice(0, ROWS).map(({ name, memories: held }) => ({
          name,
          value: held.length,
          text: `${String(held.length)} 条`,
          pick: () => pickTopic(name),
        })),
      }),
    [topics, pickTopic],
  );
  const more = topics.length > ROWS ? `最多的 ${String(ROWS)} 类` : '点开只看这一类';
  return (
    <Panel title="都关于什么" note={more} span={4}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function ChangesFigure({ revisions, now }: OverviewProps) {
  const weeks = useMemo(() => weeksOf(revisions, now), [revisions, now]);
  const drawing = useMemo(
    () =>
      columns({
        label: '每周变了几条',
        at: weeks.map(({ from }) => monthDay(from)),
        axis: false,
        height: SMALL,
        series: [
          { name: '新记', values: weeks.map(({ added }) => added), colour: 1 },
          { name: '改过', values: weeks.map(({ changed }) => changed), colour: 'neutral' },
        ],
      }),
    [weeks],
  );
  const { added, changed } = weeks.at(-1) ?? { added: 0, changed: 0 };
  return (
    <Figure
      title="每周变了几条"
      number={`${String(added + changed)} 条`}
      unit="本周"
      sub={`新记 ${String(added)}，改过 ${String(changed)}`}
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function ReadsFigure({ uses, now }: OverviewProps) {
  const reads = useMemo(() => readsOf(uses, now), [uses, now]);
  const drawing = useMemo(
    () =>
      columns({
        label: '助理每天来读几次',
        at: reads.map(({ day }) => monthDay(startOf(day))),
        axis: false,
        height: SMALL,
        series: [
          { name: '读整份', values: reads.map(({ lists }) => lists), colour: 1 },
          { name: '查一件', values: reads.map(({ searches }) => searches), colour: 5 },
        ],
      }),
    [reads],
  );
  const { lists, searches } = reads.at(-1) ?? { lists: 0, searches: 0 };
  return (
    <Figure
      title="助理来读几次"
      number={`${String(lists + searches)} 次`}
      unit="今天"
      sub={`读整份 ${String(lists)}，查一件 ${String(searches)}`}
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function WritersFigure({ memories }: OverviewProps) {
  const [writers, inferred] = useMemo(() => {
    const held = holding(memories);
    const by = [...grouped(held, ({ writer }) => writer)].sort((a, b) => b[1].length - a[1].length);
    return [by, held.filter(({ quote }) => quote === '').length] as const;
  }, [memories]);
  const drawing = useMemo(
    () =>
      bars({
        label: '最后是谁写的',
        parts: writers.slice(0, ENDINGS).map(([writer, held]) => ({
          name: writerWord(writer),
          value: held.length,
          text: `${String(held.length)} 条`,
        })),
      }),
    [writers],
  );
  return (
    <Figure title="没有你原话的" number={`${String(inferred)} 条`} sub="可能是助理推断的；下面是最后由谁写的" span={3}>
      <Chart drawing={drawing} />
    </Figure>
  );
}

function EndingsFigure({ memories, now, open }: OverviewProps) {
  const endings = useMemo(() => endingsOf(memories, now), [memories, now]);
  const drawing = useMemo(
    () =>
      bars({
        label: '还剩几天',
        parts: endings.slice(0, ENDINGS).map(({ memory, days }) => ({
          name: memory.summary,
          value: days,
          text: days <= 1 ? '今天最后一天' : `${String(days)} 天`,
          pick: () => open(idOf(memory)),
        })),
      }),
    [endings, open],
  );
  return (
    <Figure title="会到期的" number={`${String(endings.length)} 条`} sub="到期后不再给助理，留底" span={3}>
      {endings.length === 0 ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

export function Overview(props: OverviewProps) {
  const { memories, revisions, uses, now } = props;
  const held = holding(memories).length;
  const last = revisions[0];
  const read = uses.filter(({ reader }) => reader !== 'owner').at(-1);
  return (
    <>
      <Facts
        items={[
          { name: '算数的', value: `${String(held)} 条` },
          { name: '作废或到期，留底的', value: `${String(memories.length - held)} 条` },
          ...(last === undefined ? [] : [{ name: '最近一次改动', value: timeWord(last.updateTime, now) }]),
          { name: '助理最近来读', value: read === undefined ? '还没读过' : monthDay(startOf(read.day)) },
        ]}
      />
      <Board>
        <TermsPanel {...props} />
        <TopicsPanel {...props} />
      </Board>
      <Board>
        <ChangesFigure {...props} />
        <ReadsFigure {...props} />
        <WritersFigure {...props} />
        <EndingsFigure {...props} />
      </Board>
    </>
  );
}
