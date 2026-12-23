import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { DateField, Segmented } from '@ziyixi/ui-kit';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import { Link, useNavigate, useSearchParams } from 'react-router';
import type { AttemptResult } from '@ziyixi/proto/mailhero/ui/v2/delivery_pb';
import type { Endpoint } from '@ziyixi/proto/mailhero/ui/v2/endpoint_pb';
import type { SummarizeDeliveryAttemptsResponse } from '@ziyixi/proto/mailhero/ui/v2/mail_hero_ui_service_pb';
import { Board, Chart, Facts, Legend, Panel, StateMark, Steps } from '@ziyixi/ui-charts/react';
import { timeOf } from '../api/client';
import { endpointsQuery, overviewQuery, settingsQuery } from '../api/queries';
import {
  attemptColumns,
  attemptHeat,
  attemptLegend,
  attemptRing,
  deliveryFacts,
  deliverySteps,
  endpointState,
  lastAttemptsFailed,
} from '../components/attemptCharts';
import { countAll } from '../components/attemptResults';
import {
  browserZone,
  customWindow,
  dayByHour,
  daysAgo,
  drilldown,
  granularityOf,
  localDate,
  PERIODS,
  presetWindow,
  statsQuery,
  weekByHour,
  zoneRefusal,
  type Period,
} from '../components/attemptWindow';
import { Button, Empty, ErrorState, formatInstant, Loading } from '../components/UI';
import { AttemptDetail, type Opened } from './attemptDetail';

/** How often an open page moves its window on to now. */
const ADVANCE_MS = 900_000;

interface Dates {
  readonly from: string;
  readonly to: string;
}

/** The chosen period and its window, from the address (?period=30d, ?period=custom&from=…&to=…). */
function useRange() {
  const [params, setParams] = useSearchParams();
  const period: Period = PERIODS.find(({ value }) => value === params.get('period'))?.value ?? '7d';
  const [from, to] = [params.get('from'), params.get('to')];
  const [asOf, setAsOf] = useState(() => Date.now());
  // Set once the Worker refuses the browser zone; the page then uses UTC.
  const [zoneRefused, setZoneRefused] = useState(false);
  // The zone is read again whenever a window is computed, so from/to, tz and
  // the query key agree even after the OS zone changes under an open tab.
  const range = useMemo(() => {
    const browser = zoneRefused ? null : browserZone(),
      tz = browser ?? 'UTC';
    const dates: Dates = {
      from: from ?? localDate(daysAgo(asOf, 6, tz), tz),
      to: to ?? localDate(asOf, tz),
    };
    const window =
      period === 'custom'
        ? (customWindow(dates.from, dates.to, tz).value ?? presetWindow('7d', asOf, tz))
        : presetWindow(period, asOf, tz);
    return { dates, window, zoned: browser !== null };
  }, [period, from, to, asOf, zoneRefused]);
  useEffect(() => {
    if (period === 'custom') return;
    const advance = () => {
      if (!document.hidden) setAsOf(Date.now());
    };
    const timer = globalThis.setInterval(advance, ADVANCE_MS);
    document.addEventListener('visibilitychange', advance);
    return () => {
      globalThis.clearInterval(timer);
      document.removeEventListener('visibilitychange', advance);
    };
  }, [period]);
  return {
    ...range,
    period,
    asOf,
    refuseZone: () => setZoneRefused(true),
    choose: (next: Period, dates?: Dates) => {
      setParams({ period: next, ...dates }, { replace: true });
      if (next !== 'custom') setAsOf(Date.now());
    },
  };
}

/** The open window is in the address (?day=2026-11-02&hour=…), so a link opens it and Back closes it. */
function useOpened() {
  const [params, setParams] = useSearchParams();
  const day = params.get('day');
  const hour = params.get('hour');
  const setOpened = useCallback(
    (next: Opened | null) => {
      setParams(
        (before) => {
          const after = new URLSearchParams(before);
          after.delete('day');
          after.delete('hour');
          if (next !== null) after.set('day', next.day);
          if (next?.hour) after.set('hour', next.hour);
          return after;
        },
        { replace: next === null || day !== null },
      );
    },
    [day, setParams],
  );
  return [day === null ? null : { day, hour }, setOpened] as const;
}

type Range = ReturnType<typeof useRange>;
type Stats = UseQueryResult<SummarizeDeliveryAttemptsResponse>;

/** The last seven dates by hour; read once the zone is known to work. */
const useWeek = (now: number, tz: string, ready: boolean): Stats =>
  useQuery({
    ...statsQuery(weekByHour(now, tz)),
    enabled: ready,
    // The window moves on every quarter of an hour: the chart stays until the next one is read.
    placeholderData: (before) => before,
  });

/** The target new mail goes to; none while mail is only kept. */
function useTarget(): Endpoint | undefined {
  const endpoints = useQuery(endpointsQuery);
  const settings = useQuery(settingsQuery);
  return endpoints.data?.find(({ name }) => name === settings.data?.currentEndpoint);
}

/** The attempts of the chosen period; a column opens its date. */
function PeriodPanel({ range, stats, onOpen }: { range: Range; stats: Stats; onOpen: (opened: Opened) => void }) {
  const { window, period, dates, choose, zoned } = range;
  const tz = stats.data?.timeZone ?? window.tz;
  const bucket = stats.data ? granularityOf(stats.data) : window.bucket;
  const span = `${formatInstant(window.from, tz)} 到 ${formatInstant(window.to, tz)}`;
  return (
    <Panel
      title={bucket === 'hour' ? '每小时的投递' : '每天的投递'}
      note={zoned ? span : `${span}。浏览器时区用不了，按 UTC 算`}
      span={8}
      aside={
        <Segmented<Period>
          label="统计时段"
          size="s"
          options={PERIODS}
          value={period}
          onChange={(next) => choose(next)}
        />
      }
    >
      {period === 'custom' && (
        <CustomDates
          key={`${dates.from} ${dates.to}`}
          chosen={dates}
          tz={window.tz}
          apply={(chosen) => choose('custom', chosen)}
        />
      )}
      {stats.isPending || refusedZone(stats, window.tz) ? (
        <Loading label="正在读取投递统计…" />
      ) : stats.isError ? (
        <ErrorState error={stats.error} retry={() => void stats.refetch()} />
      ) : (
        <Attempts stats={stats.data} onOpen={onOpen} />
      )}
    </Panel>
  );
}

/** A zone the Worker's Intl lacks: the window is computed again in UTC instead of failing. */
const refusedZone = (stats: Stats, tz: string) => stats.isError && zoneRefusal(stats.error) && tz !== 'UTC';

export default function DashboardPage() {
  const range = useRange();
  const [opened, setOpened] = useOpened();
  const { window, period, asOf } = range;
  const overview = useQuery({ ...overviewQuery, refetchInterval: 300_000, refetchIntervalInBackground: false });
  const stats = useQuery(statsQuery(window));
  const week = useWeek(asOf, window.tz, stats.isSuccess);
  const target = useTarget();
  // Adjusted while rendering, so the refused window never reaches the screen.
  if (range.zoned && refusedZone(stats, window.tz)) range.refuseZone();
  // The window of the open date waits for the zone to be settled, as the week does.
  const openWindow = opened === null || !stats.isSuccess ? null : dayByHour(opened.day, asOf, window.tz);
  const day = opened?.day ?? '';
  const pickHour = useCallback((hour: string | null) => setOpened({ day, hour }), [day, setOpened]);
  const facts = stats.data === undefined ? [] : deliveryFacts(PERIOD_WORDS[period], stats.data.totals, overview.data);

  return (
    <>
      <h1 className="pc-visually-hidden">投递概览</h1>
      <Facts items={facts} />
      <Steps
        label="一封信送到目标的步骤"
        items={deliverySteps(overview.data, asOf, { target, missed: lastAttemptsFailed(week.data) })}
      />
      <Board>
        <PeriodPanel range={range} stats={stats} onOpen={setOpened} />
        <ResultsPanel stats={stats.data} />
        <WeekPanel week={week} now={asOf} onOpen={setOpened} />
        <TargetsPanel now={asOf} />
      </Board>
      {opened !== null && openWindow !== null && (
        <AttemptDetail opened={opened} window={openWindow} onHour={pickHour} onClose={() => setOpened(null)} />
      )}
    </>
  );
}

const PERIOD_WORDS: Readonly<Record<Period, string>> = {
  '24h': '最近 24 小时',
  '7d': '最近 7 天',
  '30d': '最近 30 天',
  custom: '所选日期',
};

/** The inclusive local dates of a custom window, applied together. */
function CustomDates({ chosen, tz, apply }: { chosen: Dates; tz: string; apply: (dates: Dates) => void }) {
  const [from, setFrom] = useState(chosen.from);
  const [to, setTo] = useState(chosen.to);
  const { value, error } = customWindow(from, to, tz);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (value !== null) apply({ from, to });
  }
  return (
    <form className="attempt-dates" onSubmit={submit}>
      <DateField label="开始日期" showLabel value={from} onChange={setFrom} />
      <DateField label="结束日期（含）" showLabel value={to} onChange={setTo} />
      <Button variant="secondary" type="submit" disabled={value === null || (from === chosen.from && to === chosen.to)}>
        应用日期
      </Button>
      {error && <span role="alert">{error}</span>}
    </form>
  );
}

/** The attempts of each hour or day; a column opens its date. */
function Attempts({ stats, onOpen }: { stats: SummarizeDeliveryAttemptsResponse; onOpen: (opened: Opened) => void }) {
  const drawing = useMemo(
    () =>
      attemptColumns(stats, {
        height: 250,
        pick: (index) => {
          const start = timeOf(stats.buckets[index]?.startTime) ?? '';
          onOpen({
            day: localDate(Date.parse(start), stats.timeZone),
            hour: granularityOf(stats) === 'hour' ? start : null,
          });
        },
      }),
    [stats, onOpen],
  );
  if (countAll(stats.totals) === 0)
    return <Empty title="这段时间没有投递" detail="新邮件转发到目标后会出现在这里。只归档的邮件不算。" />;
  return (
    <>
      <Legend items={attemptLegend(stats.totals)} />
      <Chart drawing={drawing} />
    </>
  );
}

function ResultsPanel({ stats }: { stats: SummarizeDeliveryAttemptsResponse | undefined }) {
  const navigate = useNavigate();
  const drawing = useMemo(() => {
    const [from, to] = [timeOf(stats?.startTime) ?? '', timeOf(stats?.endTime) ?? ''];
    return attemptRing(stats?.totals, (result: AttemptResult) => void navigate(drilldown(result, from, to)));
  }, [stats, navigate]);
  return (
    <Panel
      title="结果"
      note="点一项看是哪些信"
      span={4}
      aside={
        <Link className="panel-link" to="/deliveries">
          全部记录
        </Link>
      }
    >
      {stats !== undefined && countAll(stats.totals) > 0 && <Chart drawing={drawing} />}
    </Panel>
  );
}

function WeekPanel({ week, now, onOpen }: { week: Stats; now: number; onOpen: (opened: Opened) => void }) {
  const drawing = useMemo(
    () => (week.data === undefined ? null : attemptHeat(week.data, now, (day, hour) => onOpen({ day, hour }))),
    [week.data, now, onOpen],
  );
  return (
    <Panel title="几点在投递" note="最近 7 天，颜色越深次数越多" span={8}>
      {drawing !== null && <Chart drawing={drawing} />}
      {week.isError && <ErrorState error={week.error} retry={() => void week.refetch()} />}
    </Panel>
  );
}

function Target({ endpoint, current, now }: { endpoint: Endpoint; current: boolean; now: number }) {
  const { state, text } = endpointState(endpoint, now);
  return (
    <li>
      <b>
        <StateMark state={state} /> {endpoint.displayName}
      </b>
      <span className="attempt-target-state">{current ? `新信投到这里，${text}` : text}</span>
    </li>
  );
}

function TargetsPanel({ now }: { now: number }) {
  const endpoints = useQuery(endpointsQuery);
  const settings = useQuery(settingsQuery);
  return (
    <Panel
      title="投到哪里"
      span={4}
      aside={
        <Link className="panel-link" to="/endpoints">
          管理目标
        </Link>
      }
    >
      {endpoints.isError && <ErrorState error={endpoints.error} retry={() => void endpoints.refetch()} />}
      {endpoints.data?.length === 0 && <p className="muted">还没有目标，收到的信只归档。</p>}
      <ul className="attempt-targets">
        {endpoints.data?.map((endpoint) => (
          <Target
            key={endpoint.name}
            endpoint={endpoint}
            current={endpoint.name === settings.data?.currentEndpoint}
            now={now}
          />
        ))}
      </ul>
    </Panel>
  );
}
