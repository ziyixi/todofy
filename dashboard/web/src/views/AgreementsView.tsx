/**
 * 约定 (docs/design.md §6.1): what the owner decided or prefers, as Personal MCP keeps it: from which day each wording
 * counts, what it is about, what changed, and that it is read. Nothing is edited here; the owner tells the assistant.
 */
import { bars, clock, columns, monthDay, timeline, type Step } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Figure, Legend, Panel, Steps } from '@ziyixi/ui-charts/react';
import { useMemo, useState } from 'react';
import type {
  Agreement,
  AgreementReview,
  ReadAgreementsResponse,
  ReadSchedulesResponse,
} from '@ziyixi/proto/assistant/records/v1/records_service_wire';
import { useAgreements, useSchedules } from '../api/queries';
import {
  AGREEMENT_COLOURS,
  agreementLanes,
  AgreementWindow,
  chartStart,
  type OpenAgreement,
  type OpenedAgreement,
} from '../components/AgreementDetails';
import { PageUnread, ReadAgain, usePageAge } from '../components/PageRead';
import { Empty } from '../components/ui';
import {
  AGREEMENT_KIND_WORDS,
  AGREEMENT_KINDS,
  changesBetween,
  firstDecided,
  freshThisMonth,
  inForce,
  lastWeeks,
  replacedCount,
  runningOut,
  subjectsOf,
} from '../lib/agreements';
import { dayStart, firstWatched, lastDays, nextDay, startsBetween } from '../lib/schedules';

const DAY_MS = 86_400_000;
/** How many lanes the big chart takes: the ones that changed last. The rest are a click away, by subject. */
const LANES = 9;
const RUNNING_OUT = 3;
/** The comparison is weekly; later than this it did not happen. */
const REVIEW_LATE_MS = 9 * DAY_MS;

interface PageProps {
  records: ReadAgreementsResponse;
  /** The schedule registry: each start of a task read the agreements. Undefined while it is not there. */
  registry: ReadSchedulesResponse | undefined;
  now: number;
}

function reviewStep(review: AgreementReview | undefined, now: number): Step {
  const name = '每周对账';
  if (review === undefined) return { name, text: '还没对过', state: 'unknown' };
  const at = Date.parse(review.reviewed_at);
  if (now - at > REVIEW_LATE_MS) return { name, text: `${monthDay(at)} 以后没再对过`, state: 'warn' };
  const moved = review.added + review.changed;
  return { name, text: moved === 0 ? `${monthDay(at)} 都一致` : `${monthDay(at)} 补正 ${moved} 条`, state: 'ok' };
}

function stepsOf({ records, registry, now }: PageProps): Step[] {
  const week = changesBetween(records.agreements, dayStart(now, 6), now + 1);
  const today = registry === undefined ? null : startsBetween(registry, dayStart(now), now + 1);
  return [
    { name: '你说一句', text: `最近 7 天 ${week.fresh + week.replaced} 条`, state: 'ok' },
    { name: '写进存储', text: `${inForce(records.agreements).length} 条算数`, state: 'ok' },
    {
      name: '开工前读',
      text: today === null ? '还不知道' : `今天读了 ${today} 次`,
      state: today === null ? 'unknown' : today === 0 ? 'idle' : 'ok',
    },
    reviewStep(records.reviews[0], now),
  ];
}

function TermsPanel({ agreements, now, open }: { agreements: readonly Agreement[]; now: number; open: OpenAgreement }) {
  const shown = useMemo(() => inForce(agreements).slice(0, LANES), [agreements]);
  const drawing = useMemo(
    () =>
      timeline({
        label: '约定从哪天起算数',
        from: chartStart(shown, now),
        to: now,
        laneHeight: 30,
        lanes: agreementLanes(shown, now, open),
      }),
    [shown, now, open],
  );
  const more = inForce(agreements).length > shown.length ? `最近改过的 ${shown.length} 条，其余按主题点开。` : '';
  return (
    <Panel
      title="约定从哪天起算数"
      note={`${more}右边是现在的说法，灰的已经被顶替；要改直接跟助理说`}
      span={8}
      aside={
        <Legend
          items={[
            ...AGREEMENT_KINDS.map((kind) => ({ name: AGREEMENT_KIND_WORDS[kind], colour: AGREEMENT_COLOURS[kind] })),
            { name: '被顶替', colour: 'neutral' as const },
          ]}
        />
      }
    >
      <Chart drawing={drawing} />
    </Panel>
  );
}

function SubjectsPanel({
  agreements,
  now,
  open,
}: {
  agreements: readonly Agreement[];
  now: number;
  open: OpenAgreement;
}) {
  const drawing = useMemo(
    () =>
      bars({
        label: '按主题',
        parts: subjectsOf(agreements, now).map(({ name, agreements: list, fresh }) => ({
          name,
          value: list.length,
          text: `${list.length} 条`,
          sub: fresh === 0 ? '没变' : `本月 +${fresh}`,
          pick: () => open({ subject: name }),
        })),
      }),
    [agreements, now, open],
  );
  return (
    <Panel title={`${inForce(agreements).length} 条都关于什么`} note="点开看这一类的全部" span={4}>
      <Chart drawing={drawing} />
    </Panel>
  );
}

function ChangesFigure({ agreements, now }: { agreements: readonly Agreement[]; now: number }) {
  const weeks = useMemo(() => {
    const first = firstDecided(agreements);
    return lastWeeks(now).map((from) => {
      const to = dayStart(from, -7);
      return { from, changes: first === null || to <= first ? null : changesBetween(agreements, from, to) };
    });
  }, [agreements, now]);
  const drawing = useMemo(
    () =>
      columns({
        label: '每周变了几条',
        at: weeks.map(({ from }) => monthDay(from)),
        axis: false,
        height: 84,
        series: [
          { name: '新增', values: weeks.map(({ changes }) => changes?.fresh ?? null), colour: 1 },
          { name: '顶替', values: weeks.map(({ changes }) => changes?.replaced ?? null), colour: 'neutral' },
        ],
      }),
    [weeks],
  );
  const { fresh, replaced } = weeks.at(-1)?.changes ?? { fresh: 0, replaced: 0 };
  return (
    <Figure
      title="每周变了几条"
      number={`${fresh + replaced} 条`}
      unit="本周"
      sub={`新增 ${fresh}，顶替 ${replaced}`}
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function ReadsFigure({ registry, now }: { registry: ReadSchedulesResponse | undefined; now: number }) {
  const reads = useMemo(() => {
    const first = registry === undefined ? null : firstWatched(registry);
    return lastDays(now).map((day) => ({
      day,
      count:
        registry === undefined || first === null || nextDay(day) <= first
          ? null
          : startsBetween(registry, day, nextDay(day)),
    }));
  }, [registry, now]);
  const drawing = useMemo(
    () =>
      columns({
        label: '每天读了几次',
        at: reads.map(({ day }) => monthDay(day)),
        axis: false,
        height: 84,
        series: [{ name: '读了', values: reads.map(({ count }) => count), colour: 1 }],
      }),
    [reads],
  );
  const today = reads.at(-1)?.count ?? null;
  return (
    <Figure
      title="开工前读了几次"
      number={today === null ? '还没有记录' : `${today} 次`}
      {...(today === null ? {} : { unit: '今天' })}
      sub="助理的每个任务开始时读一次"
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function ReviewFigure({ review }: { review: AgreementReview | undefined }) {
  const drawing = useMemo(() => {
    const { compared = 0, added = 0, changed = 0 } = review ?? {};
    const part = (name: string, value: number) => ({
      name,
      value,
      text: `${value} 条`,
      fill: value / Math.max(1, compared),
      colour: value === 0 ? ('neutral' as const) : ('warn' as const),
    });
    return bars({ label: '对账结果', parts: [part('补记', added), part('说法不一样', changed)] });
  }, [review]);
  if (review === undefined) {
    return (
      <Figure title="和助理自己的记忆对账" number="还没对过" sub="每周对一次，缺的补记在这里" span={3}>
        {null}
      </Figure>
    );
  }
  const same = Math.max(0, review.compared - review.added - review.changed);
  const at = Date.parse(review.reviewed_at);
  return (
    <Figure
      title="和助理自己的记忆对账"
      number={`${same} 条`}
      unit="一致"
      sub={`${monthDay(at)} ${clock(at)} 比过 ${review.compared} 条`}
      span={3}
    >
      <Chart drawing={drawing} />
    </Figure>
  );
}

function RunningOutFigure({
  agreements,
  now,
  open,
}: {
  agreements: readonly Agreement[];
  now: number;
  open: OpenAgreement;
}) {
  const ends = useMemo(() => runningOut(agreements, now), [agreements, now]);
  const drawing = useMemo(
    () =>
      bars({
        label: '还剩几天',
        parts: ends.slice(0, RUNNING_OUT).map(({ agreement, days }) => ({
          name: agreement.title,
          value: days,
          text: days <= 1 ? '今天最后一天' : `${days} 天`,
          pick: () => open({ key: agreement.key }),
        })),
      }),
    [ends, open],
  );
  return (
    <Figure title="会到期的" number={`${ends.length} 条`} sub="到期自动不算数，留底" span={3}>
      {ends.length === 0 ? null : <Chart drawing={drawing} />}
    </Figure>
  );
}

function AgreementsPage(props: PageProps) {
  const { records, registry, now } = props;
  const { agreements, reviews } = records;
  const [opened, open] = useState<OpenedAgreement | null>(null);
  const review = reviews[0];
  const reviewed = review === undefined ? null : Date.parse(review.reviewed_at);
  return (
    <>
      <Facts
        items={[
          { name: '算数的约定', value: `${inForce(agreements).length} 条` },
          { name: '本月新增', value: `${freshThisMonth(agreements, now)} 条` },
          { name: '不再算数的说法', value: `${replacedCount(records)} 条，都留底` },
          { name: '上次对账', value: reviewed === null ? '还没对过' : `${monthDay(reviewed)} ${clock(reviewed)}` },
        ]}
      />
      <Steps label="一条约定怎么走" items={stepsOf(props)} />
      <Board>
        <TermsPanel agreements={agreements} now={now} open={open} />
        <SubjectsPanel agreements={agreements} now={now} open={open} />
      </Board>
      <Board>
        <ChangesFigure agreements={agreements} now={now} />
        <ReadsFigure registry={registry} now={now} />
        <ReviewFigure review={review} />
        <RunningOutFigure agreements={agreements} now={now} open={open} />
      </Board>
      {opened === null ? null : (
        <AgreementWindow
          agreements={agreements}
          registry={registry}
          opened={opened}
          now={now}
          open={open}
          onClose={() => open(null)}
        />
      )}
    </>
  );
}

export function AgreementsView({ now }: { now: Date }) {
  const query = useAgreements();
  const schedules = useSchedules();
  const records = query.data?.records;
  const registry = schedules.data?.registry;
  usePageAge(records?.generated_at ?? null);
  if (records === undefined) return <PageUnread query={query} failed="读不到约定" />;
  return (
    <>
      {query.isError ? (
        <ReadAgain query={query} at={records.generated_at} now={now} />
      ) : (
        <ReadAgain query={schedules} at={registry?.generated_at} now={now} />
      )}
      {records.agreements.length === 0 ? (
        <Empty>还没有记下任何约定。</Empty>
      ) : (
        <div>
          <AgreementsPage records={records} registry={registry} now={Date.parse(records.generated_at)} />
        </div>
      )}
    </>
  );
}
