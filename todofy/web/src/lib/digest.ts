import {
  columns,
  dayWords,
  monthDay,
  rangeOf,
  spark,
  type Colour,
  type ColumnSeries,
  type Drawing,
  type Fact,
  type HistoryBins,
  type State,
  type Step,
} from '@ziyixi/ui-charts';
import {
  idOf,
  reportStatuses,
  type LatestReports,
  type MetricDay,
  type RecommendationReport,
  type ServiceStatus,
  type SummaryReport,
} from '../api/types';
import { formatCompact, formatDuration, formatNumber, formatTime, shortDay } from './format';

/** What the 日报 page says and draws, as plain values. A day nobody counted is null: it has no column, not a zero. */

/** A daily report older than this missed its morning. */
const REPORT_STALE_MS = 26 * 3_600_000;

/** How many picks the daily brief asks for (/api/recommendation?top=10). */
export const BRIEF_PICKS = 10;

/** The picks the daily brief reads. A shorter list made earlier is kept beside them and never made again here. */
export function briefPicks(reports: LatestReports | undefined): RecommendationReport | undefined {
  return reports?.recommendations.find(({ topN }) => topN === BRIEF_PICKS);
}

type Pick = (index: number) => void;

function counted(days: readonly MetricDay[], value: (day: MetricDay) => number | undefined): (number | null)[] {
  return days.map((day) => (day.recorded ? (value(day) ?? null) : null));
}

export function lastCounted(days: readonly MetricDay[]): MetricDay | undefined {
  return days.findLast((day) => day.recorded);
}

/** A length of time on an axis, where 1.5 分 and 2 分 must not read the same. */
function formatSpan(seconds: number): string {
  return seconds < 60 ? `${Math.round(seconds)} 秒` : `${Math.round(seconds / 6) / 10} 分`;
}

function axisOf(days: readonly MetricDay[]): string[] {
  return days.map((day) => shortDay(idOf(day.name)));
}

/** The tokens a day used, over every model. */
export function tokensOf(day: MetricDay): number {
  return Object.values(day.geminiTokens).reduce((sum, tokens) => sum + tokens, 0);
}

/** The colours after the first four models; more models than that share the last one. */
const MODEL_COLOURS: readonly Colour[] = [1, 2, 3, 4];
const REST = '其他';

/** One series a model, the largest total first; the models beyond the colours are one series. */
export function modelSeries(days: readonly MetricDay[]): ColumnSeries[] {
  const totals = new Map<string, number>();
  for (const day of days) {
    for (const [model, tokens] of Object.entries(day.geminiTokens))
      totals.set(model, (totals.get(model) ?? 0) + tokens);
  }
  const models = [...totals].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([model]) => model);
  const shown = models.slice(0, MODEL_COLOURS.length);
  const rest = models.slice(MODEL_COLOURS.length);
  const series: ColumnSeries[] = shown.map((model, index) => ({
    name: model,
    colour: MODEL_COLOURS[index] ?? 1,
    values: counted(days, (day) => day.geminiTokens[model] ?? 0),
  }));
  if (rest.length === 0) return series;
  const tokensOfRest = (day: MetricDay) => rest.reduce((sum, model) => sum + (day.geminiTokens[model] ?? 0), 0);
  return [...series, { name: REST, colour: 'neutral', values: counted(days, tokensOfRest) }];
}

/** As many days as 事件 opens on. */
const MAIL_DAYS = 30;

/** The mail of the last days as 事件 counts it: the browser's days, today the last. `pick` is given the day's range. */
export function mailColumns(bins: HistoryBins, pick: (range: string) => void): Drawing {
  const from = Math.max(0, bins.at.length - MAIL_DAYS);
  const days = bins.at.slice(from);
  return columns({
    label: '每天的邮件',
    at: days.map(monthDay),
    title: (index) => dayWords(days[index] ?? 0),
    series: bins.series.map((each) => ({ ...each, values: each.values.slice(from) })),
    height: 330,
    pick: (index) => pick(rangeOf([days[index] ?? 0, days[index + 1] ?? bins.to])),
  });
}

export function latencyColumns(days: readonly MetricDay[], which: 'half' | 'most', pick: Pick, selected?: number) {
  const half = which === 'half';
  return columns({
    label: half ? '一半的信多久写完' : '九成的信多久写完',
    at: axisOf(days),
    series: [
      {
        name: half ? '中位数' : '九成以内',
        colour: half ? 1 : 3,
        values: counted(days, (day) => (half ? day.latencyP50Seconds : day.latencyP90Seconds)),
      },
    ],
    height: 150,
    format: formatSpan,
    pick,
    ...(selected === undefined ? {} : { selected }),
  });
}

export function tokenColumns(days: readonly MetricDay[], pick: Pick, selected?: number): Drawing {
  return columns({
    label: '每天用的 token',
    at: axisOf(days),
    series: modelSeries(days),
    height: 150,
    format: formatCompact,
    pick,
    ...(selected === undefined ? {} : { selected }),
  });
}

export function latencySpark(days: readonly MetricDay[], pick: Pick): Drawing {
  return spark({
    label: '摘要用时的中位数',
    at: axisOf(days),
    values: counted(days, (day) => day.latencyP50Seconds),
    format: formatDuration,
    pick,
  });
}

export function tokenSpark(days: readonly MetricDay[], pick: Pick): Drawing {
  return spark({
    label: '每天用的 token',
    at: axisOf(days),
    values: counted(days, tokensOf),
    colour: 2,
    format: formatCompact,
    pick,
  });
}

/** The line under the title: when today's report was made and from what. */
export function digestFacts(reports: LatestReports | undefined): Fact[] {
  const summary = reports?.summary;
  const recommendation = briefPicks(reports);
  const made = summary?.computedAt;
  if (summary === undefined || !made) return [];
  return [
    { name: '生成于', value: formatTime(made) },
    { name: '写进', value: `${formatNumber(summary.taskCount)} 封` },
    ...(recommendation === undefined ? [] : [{ name: '推荐', value: `${recommendation.tasks.length} 件` }]),
    { name: '模型', value: summary.model || '没有调用' },
  ];
}

function isLate(report: SummaryReport | RecommendationReport, now: number): boolean {
  return now - Date.parse(report.computedAt) > REPORT_STALE_MS;
}

/** A delayed report keeps its own generation day on the board and in the full text. */
export function lateReportTitle(report: SummaryReport | undefined, now: number): string | undefined {
  if (!report || !isLate(report, now)) return undefined;
  return (
    new Date(report.computedAt).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' }) +
    '的日报'
  );
}

function reportState(report: SummaryReport | RecommendationReport, now: number): State {
  return isLate(report, now) || reportStatuses.name(report.status) !== 'ok' ? 'warn' : 'ok';
}

/** 摘要: mail that failed first, then mail that waits, then how long a summary takes. */
function summaryStep(status: ServiceStatus | undefined, last: MetricDay | undefined): Step {
  const name = '摘要';
  const failed = status?.activeCounts?.failedSummaryCount ?? 0;
  if (failed > 0) {
    return { name, text: `${failed} 封没写成`, state: 'warn', href: '/events?state=attention&range=all' };
  }
  const waiting = (status?.activeCounts?.pendingCount ?? 0) + (status?.activeCounts?.summarizingCount ?? 0);
  if (waiting > 0) return { name, text: `${waiting} 封正在写` };
  const half = last?.latencyP50Seconds;
  if (half !== undefined) return { name, text: `中位 ${formatDuration(half)}` };
  return status === undefined ? { name, text: '还不知道', state: 'unknown' } : { name, text: '都写完了' };
}

/** A mail on its way into the report, and how each step stands. */
export function digestSteps(
  data: { status: ServiceStatus | undefined; days: readonly MetricDay[]; reports: LatestReports | undefined },
  now: number,
): Step[] {
  const { status, days, reports } = data;
  const summary = reports?.summary;
  const recommendation = briefPicks(reports);
  const received: Step =
    status === undefined
      ? { name: '收到', text: '还不知道', state: 'unknown' }
      : { name: '收到', text: `一天内 ${formatNumber(status.receivedLastDayCount)} 封` };
  return [
    received,
    summaryStep(status, lastCounted(days)),
    summary === undefined
      ? { name: '日报', text: '还没有', state: 'idle' }
      : { name: '日报', text: formatTime(summary.computedAt), state: reportState(summary, now) },
    recommendation === undefined
      ? { name: '推荐', text: '还没有', state: 'idle' }
      : { name: '推荐', text: `${recommendation.tasks.length} 件`, state: reportState(recommendation, now) },
  ];
}
