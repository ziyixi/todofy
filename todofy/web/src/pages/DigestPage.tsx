import type { Drawing } from '@ziyixi/ui-charts';
import { Board, Chart, Facts, Figure, Legend, Panel, Steps, useDayClock } from '@ziyixi/ui-charts/react';
import { LinkButton } from '@ziyixi/ui-kit';
import { useCallback, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useDailyMetrics, useEventDays, useOverview, useReports } from '../api/queries';
import { idOf, type LatestReports, type MetricDay } from '../api/types';
import { ErrorPanel, Loading } from '../components/ui';
import {
  briefPicks,
  digestFacts,
  digestSteps,
  lateReportTitle,
  lastCounted,
  latencySpark,
  mailColumns,
  tokenSpark,
  tokensOf,
} from '../lib/digest';
import { eventBins } from '../lib/events';
import { formatCompact, formatDuration } from '../lib/format';
import { DigestDetail, RankedTasks, StatusBadge, type Opened } from './digestDetail';
import { RecomputeDialog, type ReportChoice } from './RecomputeDialog';

const NO_DAYS: readonly MetricDay[] = [];

type EventDays = ReturnType<typeof useEventDays>;

/** The mail's chart waits and fails by itself: the report beside it never does. */
function MailChart({ mail, drawing }: { mail: EventDays; drawing: Drawing }) {
  if (mail.isPending) return <Loading />;
  if (mail.isError) return <ErrorPanel error={mail.error} onRetry={() => void mail.refetch()} />;
  return <Chart drawing={drawing} />;
}

/** The numbers 事件 has under the same name; a day opens there, where its mail is listed. */
function MailPanel({ mail }: { mail: EventDays }) {
  const navigate = useNavigate();
  const [now] = useDayClock();
  const bins = useMemo(() => eventBins(mail.data, now), [mail.data, now]);
  const drawing = useMemo(
    () => mailColumns(bins, (range) => void navigate(`/events?range=${range}`)),
    [bins, navigate],
  );
  return (
    <Panel
      title="每天的邮件"
      note="最近 30 天。点一天看那天的信"
      span={8}
      aside={<Legend items={bins.series.map(({ name, colour = 'neutral' }) => ({ name, colour }))} />}
    >
      <MailChart mail={mail} drawing={drawing} />
    </Panel>
  );
}

interface PanelProps {
  reports: LatestReports;
  onOpen: () => void;
  onAgain: (kind: ReportChoice) => void;
}

/** Today's report, cut to the panel; the window has all of it. */
function ReportPanel({ reports, onOpen, onAgain, lateTitle }: PanelProps & { lateTitle: string | undefined }) {
  const report = reports.summary;
  return (
    <Panel
      title={lateTitle ?? '今天的日报'}
      note="每日简报读的就是这一份"
      span={4}
      aside={report === undefined ? undefined : <StatusBadge report={report} late={Boolean(lateTitle)} />}
    >
      {report === undefined ? (
        <>
          <p className="muted">还没有日报。每天早上会自动写一份。</p>
          <LinkButton onClick={() => onAgain('summary')}>现在生成日报</LinkButton>
        </>
      ) : (
        <>
          <p className="pre digest-text digest-cut">{report.summary}</p>
          <LinkButton onClick={onOpen}>看全文</LinkButton>
          {lateTitle && <LinkButton onClick={() => onAgain('summary')}>现在生成日报</LinkButton>}
        </>
      )}
    </Panel>
  );
}

/** As many as the figures beside them are tall; the window has them all. */
const FIRST_TASKS = 3;

function RecommendationPanel({ reports, onOpen, onAgain }: PanelProps) {
  const report = briefPicks(reports);
  const all = report === undefined || report.tasks.length <= FIRST_TASKS ? '看理由' : `全部 ${report.tasks.length} 件`;
  return (
    <Panel
      title="推荐先做的"
      span={4}
      aside={report === undefined ? undefined : <LinkButton onClick={onOpen}>{all}</LinkButton>}
    >
      {report === undefined ? (
        <>
          <p className="muted">还没有推荐。</p>
          <LinkButton onClick={() => onAgain('recommendation')}>现在生成推荐</LinkButton>
        </>
      ) : (
        <RankedTasks report={report} first={FIRST_TASKS} />
      )}
    </Panel>
  );
}

function DigestBoard({
  mail,
  days,
  reports,
  lateTitle,
  onOpen,
  onAgain,
}: {
  mail: EventDays;
  days: readonly MetricDay[];
  reports: LatestReports;
  lateTitle: string | undefined;
  onOpen: (opened: Opened) => void;
  onAgain: (kind: ReportChoice) => void;
}) {
  const openDay = useCallback((index: number) => onOpen({ kind: 'day', index }), [onOpen]);
  const drawings = useMemo(
    () => ({ latency: latencySpark(days, openDay), tokens: tokenSpark(days, openDay) }),
    [days, openDay],
  );
  const last = lastCounted(days);
  const half = last?.latencyP50Seconds;
  const most = last?.latencyP90Seconds;
  return (
    <Board>
      <MailPanel mail={mail} />
      <ReportPanel
        reports={reports}
        lateTitle={lateTitle}
        onOpen={() => onOpen({ kind: 'summary' })}
        onAgain={onAgain}
      />
      <Figure
        title="写一份摘要要多久"
        number={half === undefined ? '—' : formatDuration(half)}
        sub={most === undefined ? '还没有记录' : `九成的信在 ${formatDuration(most)}内`}
        span={4}
      >
        <Chart drawing={drawings.latency} />
      </Figure>
      <Figure
        title="一天用的 token"
        number={last === undefined ? '—' : formatCompact(tokensOf(last))}
        sub={last === undefined ? '还没有记录' : `请求了 ${last.geminiCallCount} 次模型`}
        span={4}
      >
        <Chart drawing={drawings.tokens} />
      </Figure>
      <RecommendationPanel reports={reports} onOpen={() => onOpen({ kind: 'recommendation' })} onAgain={onAgain} />
    </Board>
  );
}

/** The open window is in the address (?day=2026-09-27, ?open=summary), so a link opens it and Back closes it. */
function useOpened(days: readonly MetricDay[]) {
  const [query, setQuery] = useSearchParams();
  const day = query.get('day');
  const index = day === null ? -1 : days.findIndex((each) => idOf(each.name) === day);
  const open = query.get('open');
  let opened: Opened | null = null;
  if (index >= 0) opened = { kind: 'day', index };
  else if (open === 'summary' || open === 'recommendation') opened = { kind: open };
  const setOpened = useCallback(
    (next: Opened | null) => {
      const to: Record<string, string> = {};
      if (next?.kind === 'day') to['day'] = idOf(days[next.index]?.name ?? '');
      else if (next !== null) to['open'] = next.kind;
      setQuery(to, { replace: next === null || opened !== null });
    },
    [days, opened, setQuery],
  );
  return [opened, setOpened] as const;
}

export function DigestPage() {
  const reports = useReports();
  const lateTitle = lateReportTitle(reports.data?.summary, reports.dataUpdatedAt);
  const metrics = useDailyMetrics();
  const mail = useEventDays();
  const overview = useOverview();
  const days = metrics.data ?? NO_DAYS;
  const [opened, setOpened] = useOpened(days);
  const [again, setAgain] = useState<ReportChoice | null>(null);
  // A late report is another day's: today has none yet.
  const made = {
    summary: reports.data?.summary !== undefined && lateTitle === undefined,
    recommendation: briefPicks(reports.data) !== undefined,
  };
  const pickDay = useCallback((index: number) => setOpened({ kind: 'day', index }), [setOpened]);

  function makeAgain(kind: ReportChoice) {
    setOpened(null);
    setAgain(kind);
  }

  return (
    <>
      <h1 className="visually-hidden">日报</h1>
      <Facts items={digestFacts(reports.data)} />
      <Steps
        label="一封信走进日报的步骤"
        items={digestSteps({ status: overview.data, days, reports: reports.data }, reports.dataUpdatedAt)}
      />
      {metrics.isError ? <ErrorPanel error={metrics.error} onRetry={() => void metrics.refetch()} /> : null}
      {reports.isPending || metrics.isPending ? (
        <Loading />
      ) : reports.isError ? (
        <ErrorPanel error={reports.error} onRetry={() => void reports.refetch()} />
      ) : (
        <DigestBoard
          mail={mail}
          days={days}
          reports={reports.data}
          lateTitle={lateTitle}
          onOpen={setOpened}
          onAgain={makeAgain}
        />
      )}
      {opened === null ? null : (
        <DigestDetail
          opened={opened}
          lateTitle={lateTitle}
          days={days}
          reports={reports.data}
          onPick={pickDay}
          onAgain={makeAgain}
          onClose={() => setOpened(null)}
        />
      )}
      {again === null ? null : <RecomputeDialog kind={again} made={made[again]} onClose={() => setAgain(null)} />}
    </>
  );
}
