/** The windows 用量's charts open: one allowance, one group's apps, one app's Workers, or one day (docs/design.md §20). */
import { bars, columns, type Share } from '@ziyixi/ui-charts';
import { Chart, Detail, Legend } from '@ziyixi/ui-charts/react';
import { Segmented } from '@ziyixi/ui-kit';
import { useMemo, useState } from 'react';
import {
  ANOMALY_FACTOR,
  BASELINE_WEEKS,
  HISTORY_LINES,
  RATE_DAYS,
  type QuotaPlan,
  type QuotaResource,
  type QuotaRow,
  type UsageDay,
  type UsageForecast,
  type UsageHistory,
  type WorkerRow,
} from '../../../worker/src/api-types.ts';
import { toApiError } from '../api/client';
import { useUsageHistory } from '../api/queries';
import { formatCpu, formatNumber, formatPercent, formatQuantity, formatTime, formatUtcDay } from '../lib/format';
import { QUOTA, QUOTA_UNIT } from '../lib/labels';
import { appHash, type Reg } from '../lib/registry';
import { consumerName, OTHERS, requestsBy, seriesByKind } from '../lib/usage';
import { httpsUrl } from '../lib/url';
import { NoRequests } from './NoRequests';
import { breakdownName, forecastOf, quotaNotes, quotaRemaining } from './Quotas';
import { More, Notice } from './ui';
import { shortDay, type UsagePick } from './UsageBoard';

/** How far back the history goes (GetUsageHistory `days`): a month, a quarter, all Home keeps. */
const RANGES = [28, 90, 400] as const;
type Range = (typeof RANGES)[number];
const RANGE_OPTIONS = RANGES.map((days) => ({ value: days, label: days === 400 ? '全部' : `${String(days)} 天` }));

const isLine = (id: QuotaRow['id']): id is QuotaResource => (HISTORY_LINES as readonly string[]).includes(id);

/** What one day of a line's chart says beside its amount: its baseline and who used the most. */
function dayNote(reg: Reg, line: QuotaResource, day: UsageDay): string {
  const words = [
    ...(day.partial ? ['今天到现在'] : []),
    ...(day.baseline === null ? [] : [`平时 ${formatQuantity(day.baseline, QUOTA_UNIT[line])}`]),
    ...(day.top.length === 0 ? [] : [`最多的是${day.top.map((consumer) => consumerName(reg, consumer)).join('、')}`]),
  ];
  return words.join('；');
}

function DailyChart({ reg, history }: { reg: Reg; history: UsageHistory }) {
  const { quota: line, days } = history;
  const series = useMemo(() => seriesByKind(days), [days]);
  const drawing = useMemo(
    () =>
      columns({
        label: `${QUOTA[line]}，每天的用量`,
        at: days.map((day) => shortDay(day.day)),
        series,
        height: 200,
        format: (value) => formatQuantity(value, QUOTA_UNIT[line]),
        note: (index) => {
          const day = days[index];
          return day === undefined ? undefined : dayNote(reg, line, day) || undefined;
        },
      }),
    [reg, line, days, series],
  );
  if (days.length === 0) {
    return <p className="empty">还没有这项额度的历史：每个 UTC 日结束后的第一次读取会记下前一天。</p>;
  }
  return (
    <>
      {series.length > 1 ? (
        <Legend items={series.map(({ name, colour }) => ({ name, colour: colour ?? 'neutral' }))} />
      ) : null}
      <Chart drawing={drawing} />
    </>
  );
}

/** Whether the line lasts to its period's end, in sentences: the allowance, the pace, the windows counted in. */
function Forecast({ forecast, now }: { forecast: UsageForecast; now: Date }) {
  const unit = QUOTA_UNIT[forecast.quota];
  const end = formatUtcDay(forecast.period_end);
  const left = forecast.remaining_at_period_end;
  return (
    <p>
      最近 {forecast.rate_days} 天每天约 {formatQuantity(forecast.rate, unit)}，
      {forecast.runs_out ? (
        <span className="text-warn">
          约 {formatNumber(forecast.days_left ?? 0)} 天后用完，账期还有 {formatNumber(forecast.period_days_left)} 天，
          {end}
          结束时会超出 {formatQuantity(Math.max(0, -left), unit)}
        </span>
      ) : (
        <>
          够用到{end}账期结束，到时约剩 {formatQuantity(left, unit)}
        </>
      )}
      。{forecast.window_extra > 0 ? `已算进预期窗口还要多用的 ${formatQuantity(forecast.window_extra, unit)}。` : null}
      {forecast.window_ends_at !== null && forecast.remaining_after_window !== null
        ? `窗口 ${formatTime(forecast.window_ends_at, now)} 结束后约剩 ${formatQuantity(forecast.remaining_after_window, unit)}。`
        : null}
    </p>
  );
}

/** One line's days: read when its window opens, for the range chosen there. */
function Daily({ reg, line, now }: { reg: Reg; line: QuotaResource; now: Date }) {
  const [range, setRange] = useState<Range>(RANGES[0]);
  const query = useUsageHistory(line, range, true);
  const history = query.data;
  const anomaly = history?.anomalies.find((each) => each.quota === line);
  const forecast = history?.forecasts.find((each) => each.quota === line);
  return (
    <section>
      <div className="window-head">
        <h3>每天的用量</h3>
        <Segmented<Range> label="时间范围" options={RANGE_OPTIONS} value={range} onChange={setRange} />
      </div>
      {anomaly === undefined ? null : (
        <Notice tone="warn">
          昨天（{formatUtcDay(anomaly.day)}，UTC）用了 {formatQuantity(anomaly.used, QUOTA_UNIT[line])}，是平时的{' '}
          {formatNumber(anomaly.ratio)} 倍，没有预期窗口能解释。
        </Notice>
      )}
      {history === undefined ? (
        query.isError ? (
          <Notice tone="danger">读不到每天的用量：{toApiError(query.error).message}</Notice>
        ) : (
          <div className="skeleton-block" aria-hidden="true" />
        )
      ) : (
        <DailyChart reg={reg} history={history} />
      )}
      {forecast === undefined ? null : <Forecast forecast={forecast} now={now} />}
      <More summary="怎么算的">
        <p className="small muted">
          每根柱是一个 UTC 日，取当天最后一次读取；离当天结束超过一小时的记为没有记录。平时是前 {BASELINE_WEEKS}{' '}
          周同一星期几的中位数，超过它 {ANOMALY_FACTOR} 倍算偏高。Workers CPU 和 R2
          操作按账期或自然月累计读取，用前后两天之差算当天。够不够用按最近 {RATE_DAYS} 个完整的 UTC
          日推算，是估算，不是账单。
        </p>
      </More>
    </section>
  );
}

function Consumers({ reg, row }: { reg: Reg; row: QuotaRow }) {
  const drawing = useMemo(
    () =>
      bars({
        label: `${QUOTA[row.id]}，谁用得最多`,
        parts: row.breakdown.map((item) => ({
          name: breakdownName(reg, item),
          value: item.value,
          text: formatQuantity(item.value, row.unit),
        })),
      }),
    [reg, row],
  );
  if (row.breakdown.length === 0) return null;
  return (
    <section>
      <h3>谁用得最多</h3>
      <Chart drawing={drawing} />
    </section>
  );
}

/** One allowance: how much is left, its days, who used it, and the provider's page on the limit. */
function QuotaWindow({ reg, row, plan, now }: { reg: Reg; row: QuotaRow; plan: QuotaPlan; now: Date }) {
  const remaining = quotaRemaining(row);
  const source = httpsUrl(row.source);
  return (
    <>
      <p>
        已用 <strong>{row.used === null ? '无数据' : formatQuantity(row.used, row.unit)}</strong>，共{' '}
        {formatQuantity(row.limit, row.unit)}
        {row.percent === null ? null : `（${formatPercent(row.percent)}）`}
        {remaining === null ? null : `，剩余 ${formatQuantity(remaining, row.unit)}`}。{forecastOf(row, plan)}
      </p>
      {isLine(row.id) ? <Daily key={row.id} reg={reg} line={row.id} now={now} /> : null}
      <Consumers reg={reg} row={row} />
      {quotaNotes(row, plan).map((note) => (
        <p key={note} className="small muted">
          {note}
        </p>
      ))}
      {source === null ? null : (
        <p className="window-links">
          <a href={source} target="_blank" rel="noreferrer noopener">
            限额说明<span className="visually-hidden">（新标签页）</span>
          </a>
        </p>
      )}
    </>
  );
}

function workerShare(row: WorkerRow): Share {
  const errors = row.error_percent === null ? formatNumber(row.errors) : formatPercent(row.error_percent);
  return {
    name: row.script,
    value: row.requests,
    text: `${formatNumber(row.requests)} 次`,
    sub: row.errors > 0 ? `错误 ${errors}` : '没有错误',
    colour: row.level === 'critical' ? 'danger' : row.level === 'warning' ? 'warn' : 1,
    rows: [
      { name: '错误', value: formatNumber(row.errors) },
      { name: 'CPU p99', value: row.cpu_p99_us === null ? '—' : formatCpu(row.cpu_p99_us) },
      { name: '子请求', value: formatNumber(row.subrequests) },
      { name: 'DO 请求', value: row.do_requests === null ? '—' : formatNumber(row.do_requests) },
    ],
  };
}

interface AppsProps {
  reg: Reg;
  workers: readonly WorkerRow[];
  onPick: (pick: UsagePick) => void;
}

/** One app's requests today, by Worker. */
function AppWindow({ reg, workers, name }: Omit<AppsProps, 'onPick'> & { name: string }) {
  const app = useMemo(() => requestsBy(reg, workers).find((each) => each.name === name), [reg, workers, name]);
  const drawing = useMemo(
    () => bars({ label: `${name}，今天每个 Worker 的请求`, parts: (app?.workers ?? []).map(workerShare) }),
    [name, app],
  );
  if (app === undefined) return <NoRequests />;
  return (
    <>
      <p>
        今天（UTC）到现在 <strong>{formatNumber(app.requests)}</strong> 次请求。
      </p>
      <Chart drawing={drawing} />
      {app.entry === null ? null : (
        <p className="window-links">
          <a href={appHash(app.entry)}>信号、操作和备份</a>
        </p>
      )}
    </>
  );
}

/** Several apps' requests today: a group's, or those the ring shows as one part (`named` have their own). */
function AppsWindow({ reg, workers, name, named, onPick }: AppsProps & { name: string; named?: ReadonlySet<string> }) {
  const apps = useMemo(
    () =>
      requestsBy(reg, workers).filter((app) =>
        named === undefined
          ? consumerName(reg, { app: app.entry, name: null }, 'domain') === name
          : !named.has(app.name),
      ),
    [reg, workers, name, named],
  );
  const drawing = useMemo(
    () =>
      bars({
        label: `${name}，今天每个应用的请求`,
        parts: apps.map((app) => ({
          name: app.name,
          value: app.requests,
          text: `${formatNumber(app.requests)} 次`,
          pick: () => onPick({ kind: 'app', name: app.name }),
        })),
      }),
    [name, apps, onPick],
  );
  return (
    <>
      <p>
        今天（UTC）到现在 <strong>{formatNumber(apps.reduce((sum, app) => sum + app.requests, 0))}</strong> 次请求。
      </p>
      <Chart drawing={drawing} />
    </>
  );
}

/** One day of requests: how many, how that compares, and who made the most. */
function DayWindow({ reg, day }: { reg: Reg; day: UsageDay }) {
  const drawing = useMemo(() => {
    const top = day.top.map((consumer) => ({ name: consumerName(reg, consumer), value: consumer.value }));
    const rest = (day.used ?? 0) - top.reduce((sum, each) => sum + each.value, 0);
    const all = rest > 0 ? [...top, { name: OTHERS, value: rest }] : top;
    return bars({
      label: `${formatUtcDay(day.day)}的请求，按应用`,
      parts: all.map((each) => ({
        ...each,
        text: `${formatNumber(each.value)} 次`,
        ...(each.name === OTHERS ? { colour: 'neutral' as const } : {}),
      })),
    });
  }, [reg, day]);
  if (day.used === null) return <p className="empty">这一天没有记录：当天最后一次读取离结束太远。</p>;
  return (
    <>
      <p>
        {day.partial ? '到现在' : '这一天'} <strong>{formatNumber(day.used)}</strong> 次请求
        {day.baseline === null ? null : `，平时这个星期几约 ${formatNumber(day.baseline)} 次`}
        {day.high ? (day.explained ? '，偏高，有预期窗口' : '，偏高') : null}。
      </p>
      <Chart drawing={drawing} />
    </>
  );
}

function titleOf(pick: UsagePick): string {
  if (pick.kind === 'quota') return QUOTA[pick.id];
  return pick.kind === 'day' ? `${formatUtcDay(pick.day)}（UTC）` : pick.name;
}

/** The window of whatever was picked on the board; a pick inside it changes it. */
export function UsageDetail({
  reg,
  pick,
  rows,
  workers,
  days,
  named,
  plan,
  now,
  onPick,
  onClose,
}: {
  reg: Reg;
  pick: UsagePick;
  rows: readonly QuotaRow[];
  workers: readonly WorkerRow[];
  days: readonly UsageDay[];
  /** The apps with a part of their own on the board. */
  named: ReadonlySet<string>;
  plan: QuotaPlan;
  now: Date;
  onPick: (pick: UsagePick) => void;
  onClose: () => void;
}) {
  const row = pick.kind === 'quota' ? rows.find((each) => each.id === pick.id) : undefined;
  const day = pick.kind === 'day' ? days.find((each) => each.day === pick.day) : undefined;
  return (
    <Detail title={titleOf(pick)} onClose={onClose}>
      {row === undefined ? null : <QuotaWindow reg={reg} row={row} plan={plan} now={now} />}
      {day === undefined ? null : <DayWindow reg={reg} day={day} />}
      {pick.kind !== 'app' ? null : pick.name === OTHERS ? (
        <AppsWindow reg={reg} workers={workers} name={OTHERS} named={named} onPick={onPick} />
      ) : (
        <AppWindow reg={reg} workers={workers} name={pick.name} />
      )}
      {pick.kind === 'domain' ? <AppsWindow reg={reg} workers={workers} name={pick.name} onPick={onPick} /> : null}
    </Detail>
  );
}
