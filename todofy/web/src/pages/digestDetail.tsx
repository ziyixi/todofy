import { Chart, Detail } from '@ziyixi/ui-charts/react';
import { useMemo } from 'react';
import { RecommendationReportSchema, SummaryReportSchema } from '@ziyixi/proto/todofy/report/v1/report_pb';
import { toWire } from '@ziyixi/proto/wire-json';
import {
  idOf,
  reportStatuses,
  type LatestReports,
  type MetricDay,
  type RecommendationReport,
  type SummaryReport,
} from '../api/types';
import { Badge, Button, Facts, Time } from '../components/ui';
import { latencyColumns, mailColumns, tokenColumns, tokensOf } from '../lib/digest';
import { formatDuration, formatNumber, shortDay } from '../lib/format';
import { RECOMMENDATION_STATUS, SUMMARY_STATUS } from '../lib/labels';
import type { ReportChoice } from './RecomputeDialog';

/** What the one window over the 日报 page shows. Picking inside it changes this; windows never stack. */
export type Opened = { kind: 'day'; index: number } | { kind: 'summary' } | { kind: 'recommendation' };

function MadeFrom({ report }: { report: SummaryReport | RecommendationReport }) {
  const carried = report.$typeName === 'todofy.report.v1.RecommendationReport' ? report.carryoverCount : undefined;
  return (
    <Facts
      items={[
        ['生成于', <Time key="c" value={report.computedAt} />],
        [
          '窗口',
          <span key="w">
            <Time value={report.windowStart} /> – <Time value={report.windowEnd} />
          </span>,
        ],
        ['邮件摘要数', carried ? `${report.taskCount}（其中 ${carried} 条是前几天仍待处理的邮件）` : report.taskCount],
        [
          '模型',
          report.model ? (
            <code key="m">{report.model}</code>
          ) : (
            <span key="m" className="muted">
              未调用
            </span>
          ),
        ],
      ]}
    />
  );
}

/** What the newsletter receives: the report in the wire JSON profile, the bytes /api/summary and /api/recommendation send. */
function RawJson({ value }: { value: unknown }) {
  return (
    <details className="raw-json">
      <summary>newsletter 收到的原始 JSON</summary>
      <pre className="pre">{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

const UNKNOWN_STATUS = { label: '未知状态', tone: 'neutral' } as const;

function summaryStatus(report: SummaryReport) {
  const name = reportStatuses.name(report.status);
  return name === null || name === 'model_output_invalid' ? UNKNOWN_STATUS : SUMMARY_STATUS[name];
}

function recommendationStatus(report: RecommendationReport) {
  const name = reportStatuses.name(report.status);
  return name === null ? UNKNOWN_STATUS : RECOMMENDATION_STATUS[name];
}

/** How the report's making ended, when it is not simply fine. */
export function StatusBadge({
  report,
  late = false,
}: {
  report: SummaryReport | RecommendationReport;
  late?: boolean;
}) {
  const status =
    report.$typeName === 'todofy.report.v1.SummaryReport' ? summaryStatus(report) : recommendationStatus(report);
  if (late) return <Badge tone="warn">{status.tone === 'ok' ? '不是今天的' : '不是今天的，' + status.label}</Badge>;
  return <Badge tone={status.tone}>{status.label}</Badge>;
}

/** The recommended tasks, the first of them alone or all with their reasons. */
export function RankedTasks({ report, first }: { report: RecommendationReport; first?: number }) {
  if (report.tasks.length === 0) return <p className="muted">没有推荐任务。</p>;
  return (
    <ol className="ranked">
      {report.tasks.slice(0, first).map((task) => (
        <li key={task.rank}>
          <span className="rank" aria-hidden="true">
            {task.rank}
          </span>
          <div>
            <p className="ranked-title">{task.title}</p>
            {first === undefined ? <p className="muted pre">{task.reason}</p> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Again({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <div className="action-row">
      <Button onClick={onClick}>{label}</Button>
    </div>
  );
}

function SummaryBody({ report, onAgain, late }: { report: SummaryReport; onAgain: () => void; late: boolean }) {
  return (
    <>
      <p className="pre digest-text">{report.summary}</p>
      <h3>从什么写成</h3>
      <MadeFrom report={report} />
      <RawJson value={toWire(SummaryReportSchema, report)} />
      <Again label={late ? '现在生成日报' : '重新生成摘要'} onClick={onAgain} />
    </>
  );
}

function RecommendationBody({ report, onAgain }: { report: RecommendationReport; onAgain: () => void }) {
  return (
    <>
      <RankedTasks report={report} />
      <h3>从什么写成</h3>
      <MadeFrom report={report} />
      <RawJson value={toWire(RecommendationReportSchema, report)} />
      <Again label="重新生成推荐" onClick={onAgain} />
    </>
  );
}

function DayRows({ day }: { day: MetricDay }) {
  if (!day.recorded) return <p className="muted">这天没有记录。</p>;
  const rows: [string, string][] = [
    ['收到', `${formatNumber(day.receivedCount)} 封`],
    ['写好摘要', `${formatNumber(day.completedCount)} 封`],
    ['摘要失败', `${formatNumber(day.failedCount)} 封`],
    ['一半的信写完用时', day.latencyP50Seconds === undefined ? '—' : formatDuration(day.latencyP50Seconds)],
    ['九成的信写完用时', day.latencyP90Seconds === undefined ? '—' : formatDuration(day.latencyP90Seconds)],
    ['请求模型', `${formatNumber(day.geminiCallCount)} 次`],
    ['token', formatNumber(tokensOf(day))],
    ...Object.entries(day.geminiTokens)
      .sort(([, a], [, b]) => b - a)
      .map(([model, tokens]): [string, string] => [`token · ${model}`, formatNumber(tokens)]),
  ];
  return (
    <ul className="pc-detail-rows">
      {rows.map(([name, value]) => (
        <li key={name}>
          <span>{name}</span>
          <span>{value}</span>
        </li>
      ))}
    </ul>
  );
}

function DayBody({
  days,
  index,
  onPick,
}: {
  days: readonly MetricDay[];
  index: number;
  onPick: (index: number) => void;
}) {
  const drawings = useMemo(
    () => ({
      mail: mailColumns(days, onPick, index),
      half: latencyColumns(days, 'half', onPick, index),
      most: latencyColumns(days, 'most', onPick, index),
      tokens: tokenColumns(days, onPick, index),
    }),
    [days, index, onPick],
  );
  const day = days[index];
  return (
    <>
      <p className="pc-detail-lead">点某一天，这几张图和下面的数字一起变。</p>
      <Chart drawing={drawings.mail} />
      <div className="pc-detail-columns">
        <div>
          <h3>一半的信多久写完</h3>
          <Chart drawing={drawings.half} />
        </div>
        <div>
          <h3>九成的信多久写完</h3>
          <Chart drawing={drawings.most} />
        </div>
      </div>
      <h3>用了多少 token</h3>
      <Chart drawing={drawings.tokens} />
      {day === undefined ? null : (
        <>
          <h3>{shortDay(idOf(day.name))}（UTC）的数字</h3>
          <DayRows day={day} />
        </>
      )}
    </>
  );
}

interface DigestDetailProps {
  lateTitle: string | undefined;
  opened: Opened;
  days: readonly MetricDay[];
  reports: LatestReports | undefined;
  onPick: (index: number) => void;
  onAgain: (kind: ReportChoice) => void;
  onClose: () => void;
}

export function DigestDetail({ opened, days, reports, onPick, onAgain, onClose, lateTitle }: DigestDetailProps) {
  if (opened.kind === 'day') {
    return (
      <Detail title={`${shortDay(idOf(days[opened.index]?.name ?? ''))} 的邮件`} onClose={onClose}>
        <DayBody days={days} index={opened.index} onPick={onPick} />
      </Detail>
    );
  }
  if (opened.kind === 'summary') {
    const report = reports?.summary;
    return report === undefined ? null : (
      <Detail title={lateTitle ?? '今天的日报'} onClose={onClose}>
        {lateTitle && <StatusBadge report={report} late />}
        <SummaryBody report={report} onAgain={() => onAgain('summary')} late={Boolean(lateTitle)} />
      </Detail>
    );
  }
  const report = reports?.recommendations[0];
  return report === undefined ? null : (
    <Detail title={`推荐任务 · 前 ${report.topN} 项`} onClose={onClose}>
      <RecommendationBody report={report} onAgain={() => onAgain('recommendation')} />
    </Detail>
  );
}
