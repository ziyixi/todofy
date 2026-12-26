/**
 * The first screen's one window: the part that was picked over the last 14 days as a chart, then the same part of the
 * newest run. Picking inside it shows another part in the same window.
 */
import { useQuery } from '@tanstack/react-query';
import { bars, columns, matrix, timeline, type ColumnsOptions } from '@ziyixi/ui-charts';
import { Chart, Detail, Legend, StateMark } from '@ziyixi/ui-charts/react';
import { useMemo, type ReactNode } from 'react';
import type { Edition, StoryOutcome } from '@ziyixi/proto/newsletter/ui/v1/edition_wire';
import type { Run } from '@ziyixi/proto/newsletter/ui/v1/run_wire';
import { sourceCatalogQuery } from './api.ts';
import {
  count,
  directionName,
  disposition,
  dropReason,
  duration,
  issueDate,
  nodeNameById,
  nodeState,
  seconds,
  sourceCode,
  storyResult,
  wholeSeconds,
} from './format.ts';
import { dayMark } from './outcome.ts';
import { issueHref, openToday, runHref, type Opened } from './route.ts';
import { sourceName } from './sources.ts';
import { dropped, lanesOf, runWords, sentTime, stateOf, type Day } from './today.ts';
import {
  candidateDays,
  deliveryGrid,
  directionBars,
  directionDays,
  dropDays,
  feedDays,
  formDays,
  itemBars,
  nodeDays,
  nodeOf,
  reviewDays,
  sourceGrid,
} from './windows.ts';

interface WindowProps {
  /** Which one of its kind: a direction, a node, a day, a reason. */
  readonly id: string;
  readonly days: readonly Day[];
  /** The newest run. */
  readonly run: Run | undefined;
  readonly edition: Edition | undefined;
  /** When the days were read: where the bars of a step that is still going end. */
  readonly now: number;
}

const Lead = ({ children }: { children: ReactNode }) => <p className="pc-detail-lead">{children}</p>;

/** The columns over the 14 days; stacked ones name their colours, and a colour no day has stays out. */
function Days({ options }: { options: ColumnsOptions }) {
  const drawing = useMemo(() => columns(options), [options]);
  const seen = options.series.filter(({ values }) => values.some(Boolean));
  return (
    <>
      {options.series.length > 1 && seen.length > 0 ? (
        <div className="chart-legend">
          <Legend items={seen.map(({ name, colour = 1 }) => ({ name, colour }))} />
        </div>
      ) : null}
      <Chart drawing={drawing} />
    </>
  );
}

/** `线索 124 条，进候选 31 条`: the parts that were recorded. */
const words = (...parts: (string | false | undefined)[]): string => parts.filter(Boolean).join('，');

function DirectionSources({ direction }: { direction: string }) {
  const catalog = useQuery(sourceCatalogQuery);
  const drawing = useMemo(() => {
    const sources = (catalog.data?.sources ?? []).filter((source) => source.direction_id === direction);
    const grid = sourceGrid(sources);
    return grid && matrix(grid);
  }, [catalog.data, direction]);
  if (catalog.isPending) return <p className="muted">正在读取来源…</p>;
  if (drawing === null) return <p className="muted">{catalog.isError ? '来源暂时读不到。' : '没有来源记录。'}</p>;
  return <Chart drawing={drawing} />;
}

function countTime(run: Run | undefined): string {
  return run?.state === 'running' || run?.state === 'queued' ? '截至目前' : '最近一次';
}

function DirectionWindow({ id, days, run }: WindowProps) {
  const options = useMemo(() => directionDays(days, id, openToday), [days, id]);
  const row = run?.funnel?.find((each) => each.direction === id);
  return (
    <>
      <Lead>
        {row
          ? words(
              `${countTime(run)} ${(row.pooled_count ?? 0) + (row.dropped_count ?? 0)} 条线索里 ${row.pooled_count ?? 0} 条进候选`,
              `入选 ${row.selected_count ?? 0} 条`,
              `刊出 ${row.published_count ?? 0} 条`,
              row.elapsed_seconds !== undefined && `用了 ${duration(row.elapsed_seconds)}`,
            )
          : '最近一次运行没有这个方向的记录'}
        。
      </Lead>
      <Days options={options} />
      <h3>它的来源，最近几次</h3>
      <DirectionSources direction={id} />
      <p className="detail-links">
        <a href="#/sources">全部来源</a>
      </p>
    </>
  );
}

function DropWindow({ id, days, run }: WindowProps) {
  const options = useMemo(() => dropDays(days, id, openToday), [days, id]);
  const today = useMemo(
    () =>
      run &&
      bars(
        directionBars(
          run,
          `${countTime(run)}各方向${dropReason(id)}的线索`,
          (row) => dropped(row, id) ?? 0,
          () => undefined,
          openToday,
        ),
      ),
    [run, id],
  );
  const why: Readonly<Record<string, string>> = {
    history: '以前的简报已经写过或看过，不再写第二遍。',
    duplicate: '同一件事在别处已经有一条，留下证据最好的那条。',
    research_cap: '研究类候选有名额，超出的留到以后。',
    pool_cap: '候选池放满以后，排在后面的不再进来。',
  };
  return (
    <>
      <Lead>{why[id] ?? '候选池没有收下的线索。'}</Lead>
      <Days options={options} />
      <h3>{countTime(run)}，按方向</h3>
      {today ? <Chart drawing={today} /> : null}
    </>
  );
}

function NodeWindow({ id, days, run }: WindowProps) {
  const options = useMemo(() => nodeDays(days, id, openToday), [days, id]);
  const node = nodeOf(run, id);
  const items = useMemo(() => (node?.items?.length ? bars(itemBars(node, openToday)) : null), [node]);
  return (
    <>
      <Lead>
        {node
          ? words(
              `最近一次${nodeState(node.state).label}`,
              node.end_time !== undefined && `用了 ${duration(seconds(node.start_time, node.end_time))}`,
              node.budget_seconds !== undefined &&
                `${node.item_count ? '每一项' : ''}预算 ${wholeSeconds(node.budget_seconds)}`,
              node.error_code && `错误码 ${node.error_code}`,
            )
          : '最近一次运行没有这一步'}
        。{node?.item_count ? '柱子是当天最慢的一项。' : ''}
      </Lead>
      <Days options={options} />
      {items ? (
        <>
          <h3>最近一次的每一项</h3>
          <Chart drawing={items} />
        </>
      ) : null}
      {run ? (
        <p className="detail-links">
          <a href={runHref(run.name)}>运行详情</a>
        </p>
      ) : null}
    </>
  );
}

function RunLanes({ run, sent, now }: { run: Run | undefined; sent: string | undefined; now: number }) {
  const drawing = useMemo(() => {
    const lanes = run?.nodes ? lanesOf(run, sent, run.end_time ? 0 : now, openToday) : null;
    return lanes && timeline(lanes);
  }, [run, sent, now]);
  if (drawing) return <Chart drawing={drawing} />;
  return <p className="muted">{run?.state === 'queued' ? '这次运行还没有开始。' : '这次运行没有逐步的记录。'}</p>;
}

function DayWindow({ id, days, edition, now }: WindowProps) {
  const day = days.find((each) => each.date === id);
  const run = day?.run;
  const sent = sentTime(run, edition);
  if (day === undefined || !day.status.run) return <Lead>这天没有运行。</Lead>;
  const mark = dayMark(day.status);
  return (
    <>
      <Lead>
        <StateMark state={stateOf(mark.tone)} />
        {run
          ? words(
              runWords(run, sent),
              run.end_time !== undefined && `用了 ${duration(seconds(run.start_time, run.end_time))}`,
              run.usage?.call_count !== undefined && `调用模型 ${count(run.usage.call_count)} 次`,
            )
          : mark.label}
        。{run?.delivery_state === 'unknown' ? '先核对实际邮件，不能换请求键重发。' : ''}
      </Lead>
      <RunLanes run={run} sent={sent} now={now} />
      <p className="detail-links">
        <a href={runHref(day.status.run)}>运行详情</a>
        {day.status.edition ? <a href={issueHref(day.status.edition)}>读这一期</a> : null}
      </p>
    </>
  );
}

function FeedsWindow({ days, run }: WindowProps) {
  const options = useMemo(() => feedDays(days, openToday), [days]);
  const catalog = useQuery(sourceCatalogQuery);
  const failures = run?.feeds?.failures ?? [];
  return (
    <>
      <Lead>
        {run?.feeds
          ? words(
              `${countTime(run)} ${run.feeds.source_count ?? 0} 个订阅源里 ${run.feeds.ok_count ?? 0} 个正常`,
              run.feeds.seed_count !== undefined && `送来 ${count(run.feeds.seed_count)} 条`,
            )
          : '最近一次运行没有订阅源的记录'}
        。
      </Lead>
      <Days options={options} />
      {failures.length > 0 ? (
        <>
          <h3>最近一次没读到的</h3>
          <ul className="pc-detail-rows">
            {failures.map((failure) => (
              <li key={failure.source_id}>
                <span>{sourceName(catalog.data, failure.source_id)}</span>
                <span>{sourceCode(failure.code).label}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="detail-links">
        <a href="#/sources">全部来源</a>
      </p>
    </>
  );
}

function CandidatesWindow({ days, run }: WindowProps) {
  const options = useMemo(() => candidateDays(days, openToday), [days]);
  const today = useMemo(
    () =>
      run &&
      bars(
        directionBars(
          run,
          `${countTime(run)}各方向进候选的线索`,
          (row) => row.pooled_count ?? 0,
          (row) => `入选 ${row.selected_count ?? 0}`,
          openToday,
        ),
      ),
    [run],
  );
  return (
    <>
      <Lead>
        {!run
          ? '没有运行记录'
          : run.state === 'queued'
            ? '这次运行还没有开始'
            : words(`${countTime(run)} ${run.candidate_count ?? 0} 条候选`, `入选 ${run.selected_count ?? 0} 条`)}
        。
      </Lead>
      <Days options={options} />
      <h3>{countTime(run)}，按方向</h3>
      {today ? <Chart drawing={today} /> : null}
    </>
  );
}

function StoryRows({ stories, value }: { stories: readonly StoryOutcome[]; value: (story: StoryOutcome) => string }) {
  if (stories.length === 0) return <p className="muted">这次运行没有留下逐条的记录。</p>;
  return (
    <ul className="pc-detail-rows">
      {stories.map((story) => (
        <li key={story.story_id}>
          <span>{story.title}</span>
          <span>{value(story)}</span>
        </li>
      ))}
    </ul>
  );
}

function IssueLink({ run }: { run: Run | undefined }) {
  if (!run?.edition) return null;
  return (
    <p className="detail-links">
      <a href={issueHref(run.edition)}>读这一期</a>
    </p>
  );
}

function StoriesWindow({ days, run }: WindowProps) {
  const options = useMemo(() => formDays(days, openToday), [days]);
  return (
    <>
      <Lead>入选的每一条最后写成深读、简讯或观察；证据不够或放不下的暂缓，留给以后。</Lead>
      <Days options={options} />
      <h3>最近一次入选的</h3>
      <StoryRows stories={run?.stories ?? []} value={(story) => disposition(story.disposition) ?? '没有记录'} />
      <IssueLink run={run} />
    </>
  );
}

/** The results that need no look, listed after the others. */
const PASSED = ['confirmed_signal', 'approved'];

function ReviewWindow({ days, run }: WindowProps) {
  const options = useMemo(() => reviewDays(days, openToday), [days]);
  const read = (run?.stories ?? []).filter((story) => story.result);
  const last = (story: StoryOutcome): number => PASSED.indexOf(story.result ?? '');
  return (
    <>
      <Lead>每一条写完后由另一次调用对照来源核对：通过、改过再通过，或者撤下。</Lead>
      <Days options={options} />
      <h3>最近一次核对的</h3>
      <StoryRows stories={read.toSorted((a, b) => last(a) - last(b))} value={(story) => storyResult(story.result)} />
      <IssueLink run={run} />
    </>
  );
}

function DeliveryWindow({ days, run, edition }: WindowProps) {
  const drawing = useMemo(() => matrix(deliveryGrid(days, openToday)), [days]);
  return (
    <>
      <Lead>
        {run ? `${issueDate(run.issue_date)}：${runWords(run, sentTime(run, edition))}。` : ''}
        {run?.delivery_state === 'unknown' ? '先核对实际邮件，不能换请求键重发。' : ''}
        发出是邮件服务收下了；点一天看那次运行。
      </Lead>
      <Chart drawing={drawing} />
      <IssueLink run={run} />
    </>
  );
}

const WINDOWS: Readonly<
  Record<Opened['kind'], { title: (id: string) => string; Body: (props: WindowProps) => ReactNode }>
> = {
  direction: { title: (id) => `${directionName(id)}方向`, Body: DirectionWindow },
  node: { title: (id) => `${nodeNameById(id)}用了多久`, Body: NodeWindow },
  day: { title: (id) => issueDate(id, true), Body: DayWindow },
  drop: { title: (id) => `没进候选：${dropReason(id)}`, Body: DropWindow },
  feeds: { title: () => '搜集', Body: FeedsWindow },
  candidates: { title: () => '候选', Body: CandidatesWindow },
  stories: { title: () => '写作', Body: StoriesWindow },
  review: { title: () => '核对', Body: ReviewWindow },
  delivery: { title: () => '发出', Body: DeliveryWindow },
};

export function TodayDetail({
  what: { kind, id },
  read,
  missing,
  ...rest
}: Omit<WindowProps, 'id'> & { what: Opened; read: boolean; missing: string }) {
  const { title, Body } = WINDOWS[kind];
  return (
    <Detail title={title(id)} onClose={() => openToday()}>
      {read ? <Body id={id} {...rest} /> : <p className="muted">{missing}。</p>}
    </Detail>
  );
}
