import { useState, type FormEvent } from 'react';
import {
  ANOMALY_FACTOR,
  BASELINE_WEEKS,
  FIRST_LINE,
  HISTORY_LINES,
  RATE_DAYS,
  RATE_MIN_DAYS,
  WINDOW_MAX_DAYS,
  WINDOWS_OPEN_MAX,
  type QuotaResource,
  type UsageAnomaly,
  type UsageConsumer,
  type UsageDay,
  type UsageForecast,
  type UsageHistory,
  type UsageWindow,
} from '../../../worker/src/api-types.ts';
import { ApiError, api, newRequestId, type UsageWindowAsk } from '../api/client';
import { useOpsWrite, useUsageHistory } from '../api/queries';
import { formatNumber, formatQuantity, formatTime, formatUtcDay } from '../lib/format';
import { QUOTA, QUOTA_UNIT, WINDOW_VIA } from '../lib/labels';
import { nameOf, type Reg } from '../lib/registry';
import { Modal } from './Modal';
import { Button, Grid, More, Notice, Pill } from './ui';

/** How far back the history goes (GetUsageHistory `days`): a month, a quarter, all Home keeps. */
const RANGES = [30, 90, 400] as const;
type Range = (typeof RANGES)[number];
const HOUR_MS = 3_600_000;

function amount(line: QuotaResource, value: number): string {
  return formatQuantity(value, QUOTA_UNIT[line]);
}

/** An amount that never breaks between its number and its unit ("10,000 / neurons"). */
function Amount({ line, value }: { line: QuotaResource; value: number }) {
  return <span className="nowrap">{amount(line, value)}</span>;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message;
  return '操作失败，请稍后重试';
}

/**
 * 用量's own parts (docs/design.md §20): the exhaustion forecasts, yesterday's anomalies, the windows of expected usage
 * and one line's daily history, all from GetUsageHistory; the Cloudflare page's parts follow them.
 */
export function UsagePanel({ reg, now }: { reg: Reg; now: Date }) {
  const [line, setLine] = useState<QuotaResource>(FIRST_LINE);
  const [range, setRange] = useState<Range>(RANGES[0]);
  const history = useUsageHistory(line, range, true);
  const data = history.data;
  return (
    <>
      {history.isError && !data ? <Notice tone="danger">无法读取用量历史：{errorText(history.error)}</Notice> : null}
      {data ? <Forecasts history={data} now={now} /> : null}
      <section className="cf-section" aria-labelledby="history-title">
        <h2 id="history-title">每日用量</h2>
        {data?.anomalies.map((anomaly) => (
          <AnomalyNotice key={anomaly.quota} anomaly={anomaly} />
        ))}
        <div className="usage-controls">
          <label className="field">
            <span className="small muted">额度</span>
            <select value={line} onChange={(event) => setLine(event.target.value as QuotaResource)}>
              {HISTORY_LINES.map((id) => (
                <option key={id} value={id}>
                  {QUOTA[id]}
                </option>
              ))}
            </select>
          </label>
          <div className="segmented" role="group" aria-label="时间范围">
            {RANGES.map((days) => (
              <button
                key={days}
                type="button"
                className={`seg-btn${range === days ? ' is-active' : ''}`}
                aria-pressed={range === days}
                onClick={() => setRange(days)}
              >
                {days === 400 ? '全部（400 天）' : `${String(days)} 天`}
              </button>
            ))}
          </div>
        </div>
        {data && data.quota === line ? <DailyHistory reg={reg} history={data} /> : <p className="empty">正在读取…</p>}
        <More>
          <p className="small muted">
            每根柱是一个 UTC
            日，取当天最后一次读取（每半小时一次；最后一次读取离当天结束超过一小时的日子记为未知）；最右边浅色的是今天到现在。横线是基线：前{' '}
            {BASELINE_WEEKS} 周同一星期几的中位数，不足 {BASELINE_WEEKS} 周不判断；超过基线 {ANOMALY_FACTOR}{' '}
            倍的日子标为偏高，没有窗口覆盖时第二天生成事项。Workers CPU 和 R2
            操作按账期或自然月累计读取，用前后两天之差算当天，缺前一天或前一天未知就空着。
          </p>
        </More>
      </section>
      {data ? <WindowsSection windows={data.windows} now={now} /> : null}
    </>
  );
}

function Forecasts({ history, now }: { history: UsageHistory; now: Date }) {
  return (
    <section className="cf-section" aria-labelledby="forecast-title">
      <h2 id="forecast-title">耗尽预测</h2>
      <p className="small muted">按最近 {RATE_DAYS} 天的平均速度估算，不是账单。</p>
      {history.forecasts.length === 0 ? (
        <p className="empty">
          {history.forecast_at === null
            ? '今天还没有算过预测：每次定时检查（每半小时）都会重算。'
            : `暂不预测：最新用量不是今天的，或还没有 ${RATE_MIN_DAYS} 个完整的 UTC 日，或当前套餐没有按账期计的额度。`}
        </p>
      ) : (
        <Grid list fit>
          {history.forecasts.map((forecast) => (
            <ForecastCard key={forecast.quota} forecast={forecast} now={now} />
          ))}
        </Grid>
      )}
      <More>
        <p className="small muted">
          按最近 {RATE_DAYS} 个完整 UTC 日（至少 {RATE_MIN_DAYS}{' '}
          个）的平均速度推算，先扣掉预期窗口在这些天的预计增量，再把还在进行或未开始的窗口的预计增量算进剩余量。只预测当前套餐按账期计的额度（
          {history.plan === 'paid' ? 'Workers Paid 账期' : 'Workers Free 下只有 R2 按自然月'}
          ）。这是估算，不是账单。
        </p>
      </More>
    </section>
  );
}

function AnomalyNotice({ anomaly }: { anomaly: UsageAnomaly }) {
  return (
    <Notice tone="warn">
      昨天（{formatUtcDay(anomaly.day)}，UTC）{QUOTA[anomaly.quota]}用了 {amount(anomaly.quota, anomaly.used)}，是基线{' '}
      {amount(anomaly.quota, anomaly.baseline)}的 {formatNumber(anomaly.ratio)} 倍，没有预期窗口能解释，已生成事项。
    </Notice>
  );
}

function ForecastCard({ forecast, now }: { forecast: UsageForecast; now: Date }) {
  const line = forecast.quota;
  const end = formatUtcDay(forecast.period_end);
  return (
    <li className={`card card-compact${forecast.runs_out ? ' card-tone-warning' : ''}`}>
      <div className="card-head">
        <span className="card-title">{QUOTA[line]}</span>
        {forecast.runs_out ? <Pill tone="warn">账期内用完</Pill> : <Pill tone="ok">够用到账期结束</Pill>}
      </div>
      <p>
        {forecast.runs_out ? (
          <>
            约 {formatNumber(forecast.days_left ?? 0)} 天后用完，账期还有 {formatNumber(forecast.period_days_left)} 天
          </>
        ) : (
          <>
            账期还有 {formatNumber(forecast.period_days_left)} 天，{end}结束时预计剩余{' '}
            <Amount line={line} value={forecast.remaining_at_period_end} />
          </>
        )}
      </p>
      <p className="small">
        已用 <Amount line={line} value={forecast.used} /> / <Amount line={line} value={forecast.limit} /> · 每天约{' '}
        <Amount line={line} value={forecast.rate} />
        （近 {forecast.rate_days} 天）
      </p>
      {forecast.runs_out ? (
        <p className="small">
          {end}结束时预计超出 <Amount line={line} value={Math.max(0, -forecast.remaining_at_period_end)} />
        </p>
      ) : null}
      {forecast.window_extra > 0 ? (
        <p className="small muted">
          已算进预期窗口还要多用的 <Amount line={line} value={forecast.window_extra} />
        </p>
      ) : null}
      {forecast.window_ends_at !== null && forecast.remaining_after_window !== null ? (
        <p className="small">
          窗口结束（<span className="nowrap">{formatTime(forecast.window_ends_at, now)}</span>）后预计剩余{' '}
          <Amount line={line} value={forecast.remaining_after_window} />
        </p>
      ) : null}
      {forecast.windows > 0 ? (
        <p className="small muted">有 {forecast.windows} 个窗口进行中：Home 只上报，不自动停止任何工作。</p>
      ) : null}
    </li>
  );
}

// ---- the windows of expected usage ---------------------------------------------------------------------------

/** A window's state: informational at every stage (an expected window is not a problem), never a warning. */
function windowState(window: UsageWindow, now: Date): { tone: 'info' | 'neutral'; label: string } {
  if (!window.open) return { tone: 'neutral', label: '已结束' };
  return new Date(window.starts_at) > now ? { tone: 'neutral', label: '未开始' } : { tone: 'info', label: '进行中' };
}

function WindowsSection({ windows, now }: { windows: readonly UsageWindow[]; now: Date }) {
  const end = useOpsWrite((name: string) => api.endUsageWindow(name, newRequestId()));
  const [ending, setEnding] = useState<UsageWindow | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  function confirm() {
    if (ending === null) return;
    end.mutate(ending.name, {
      onSuccess: (answer) =>
        setMessage({ ok: true, text: answer.window === null ? '已取消这个还没开始的窗口。' : '窗口已结束。' }),
      onError: (error) => setMessage({ ok: false, text: `操作失败：${errorText(error)}` }),
      onSettled: () => setEnding(null),
    });
  }
  return (
    <section className="cf-section" aria-labelledby="windows-title">
      <h2 id="windows-title">预期用量窗口</h2>
      <p className="small muted">预期的高用量（例如一次 backfill）：窗口内不按异常生成事项。</p>
      <More>
        <p className="small muted">
          登记一段预期的高用量（例如一次 backfill）：窗口覆盖的日子不再按异常生成事项，耗尽预测扣除它的预计增量；Home
          不会因此启停或取消任何工作。最多 {WINDOWS_OPEN_MAX} 个未结束的窗口，每个最长 {WINDOW_MAX_DAYS} 天；运维 agent
          和 Duet 登记的窗口针对一项或全部额度，不填预计增量。
        </p>
      </More>
      {windows.length === 0 ? (
        <p className="empty">还没有窗口。</p>
      ) : (
        <ul className="grid">
          {windows.map((window) => {
            const state = windowState(window, now);
            return (
              <li key={window.name} className="card card-compact">
                <div className="card-head">
                  <span className="card-title">{window.quota === null ? '全部额度' : QUOTA[window.quota]}</span>
                  <Pill tone={state.tone}>{state.label}</Pill>
                </div>
                <p className="small">
                  <span className="nowrap">{formatTime(window.starts_at, now)}</span> –{' '}
                  <span className="nowrap">{formatTime(window.ends_at, now)}</span>
                </p>
                <p className="small muted">
                  {window.quota !== null && window.expected_extra !== null
                    ? `预计多用 ${amount(window.quota, window.expected_extra)}`
                    : '未填预计增量'}{' '}
                  · {WINDOW_VIA[window.via]}
                </p>
                {window.open ? (
                  <Button onClick={() => setEnding(window)} disabled={end.isPending}>
                    {state.label === '未开始' ? '取消' : '现在结束'}
                  </Button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {message ? (
        <div role={message.ok ? 'status' : 'alert'}>
          <Notice tone={message.ok ? 'ok' : 'warn'}>{message.text}</Notice>
        </div>
      ) : null}
      <details className="more usage-form-wrap">
        <summary>登记窗口</summary>
        <WindowForm now={now} />
      </details>
      {ending ? (
        <Modal
          title={windowState(ending, now).label === '未开始' ? '取消这个窗口？' : '现在结束这个窗口？'}
          busy={end.isPending}
          onClose={() => !end.isPending && setEnding(null)}
          footer={
            <>
              <Button disabled={end.isPending} onClick={() => setEnding(null)} data-autofocus>
                取消
              </Button>
              <Button disabled={end.isPending} onClick={confirm}>
                确认
              </Button>
            </>
          }
        >
          <p>
            {windowState(ending, now).label === '未开始'
              ? '这个窗口还没开始，会被删除。'
              : '窗口从现在起结束，预计增量按已经过去的部分缩小；之后这项额度的异常照常生成事项。'}
          </p>
        </Modal>
      ) : null}
    </section>
  );
}

/** A `<input type="datetime-local">` value (the browser's zone) of an instant, to the minute. */
function localInput(at: Date): string {
  const shifted = new Date(at.getTime() - at.getTimezoneOffset() * 60_000);
  return shifted.toISOString().slice(0, 16);
}

function WindowForm({ now }: { now: Date }) {
  const add = useOpsWrite((ask: UsageWindowAsk) => api.addUsageWindow(ask, newRequestId()));
  const [quota, setQuota] = useState<QuotaResource | 'all'>(FIRST_LINE);
  const [start, setStart] = useState(() => localInput(now));
  const [end, setEnd] = useState(() => localInput(new Date(now.getTime() + 24 * HOUR_MS)));
  const [extra, setExtra] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  function submit(event: FormEvent) {
    event.preventDefault();
    const startsAt = new Date(start);
    const endsAt = new Date(end);
    const expected = quota === 'all' || extra.trim() === '' ? null : Number(extra);
    if (Number.isNaN(startsAt.getTime()) || Number.isNaN(endsAt.getTime()) || endsAt <= startsAt) {
      setMessage({ ok: false, text: '结束时间要晚于开始时间。' });
      return;
    }
    if (expected !== null && (!Number.isFinite(expected) || expected < 0)) {
      setMessage({ ok: false, text: '预计增量要是不小于 0 的数字。' });
      return;
    }
    add.mutate(
      {
        quota: quota === 'all' ? null : quota,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
        expected_extra: expected,
      },
      {
        onSuccess: () => {
          setMessage({ ok: true, text: '已登记。' });
          setExtra('');
        },
        onError: (error) => setMessage({ ok: false, text: `登记失败：${errorText(error)}` }),
      },
    );
  }
  return (
    <form className="panel usage-form" onSubmit={submit} aria-label="登记窗口">
      <div className="usage-form-fields">
        <label className="field">
          <span className="small muted">额度</span>
          <select value={quota} onChange={(event) => setQuota(event.target.value as QuotaResource | 'all')}>
            {HISTORY_LINES.map((id) => (
              <option key={id} value={id}>
                {QUOTA[id]}
              </option>
            ))}
            <option value="all">全部额度</option>
          </select>
        </label>
        <label className="field">
          <span className="small muted">开始（本地时间）</span>
          <input type="datetime-local" value={start} onChange={(event) => setStart(event.target.value)} required />
        </label>
        <label className="field">
          <span className="small muted">结束（本地时间）</span>
          <input type="datetime-local" value={end} onChange={(event) => setEnd(event.target.value)} required />
        </label>
        <label className="field">
          <span className="small muted">
            预计多用（
            {quota === 'all'
              ? '全部额度不填'
              : `单位：${formatQuantity(0, QUOTA_UNIT[quota]).replace(/^0\s*/, '')}，可不填`}
            ）
          </span>
          <input
            type="number"
            min="0"
            step="any"
            inputMode="decimal"
            value={extra}
            disabled={quota === 'all'}
            onChange={(event) => setExtra(event.target.value)}
          />
        </label>
      </div>
      <p className="small muted">
        开始最早可以是 7 天前（解释已经发生的用量），最晚 30 天后；不填预计增量的窗口只用于解释异常，不影响预测。
      </p>
      <div className="cluster">
        <Button type="submit" variant="primary" disabled={add.isPending}>
          {add.isPending ? '正在登记…' : '登记'}
        </Button>
      </div>
      {message ? (
        <p className="small refresh-message" role={message.ok ? 'status' : 'alert'}>
          {message.text}
        </p>
      ) : null}
    </form>
  );
}

// ---- one line's daily history ----------------------------------------------------------------------------------

/**
 * The chart's geometry, in percent of its plot box. The bars are an SVG stretched to the box (preserveAspectRatio none,
 * its strokes not scaled); every label is HTML in the page's own type size, so no width of screen scales the text up or
 * down. The top value sits PLOT_HEADROOM below the frame, so its label stays clear of it.
 */
export const PLOT_HEADROOM = 0.12;
/** One day's slot in the SVG's own units (the viewBox is days × SLOT wide, 100 high). */
const SLOT = 10;

/** A value's height in the plot, as a percent from its top (0: the frame, 100: the axis). */
export function plotY(value: number, top: number): number {
  return 100 - (value / Math.max(1, top)) * (100 - PLOT_HEADROOM * 100);
}

export interface ChartLabel {
  readonly text: string;
  /** Percent of the plot box: from its left (an x label) or from its top (a y label). */
  readonly at: number;
  /** Which edge of the text sits at `at`: the first and last day keep inside the box, never clipped at its edges. */
  readonly align: 'start' | 'middle' | 'end';
}

/** The day labels: the first, the middle and the last day; the first starts at the box's left edge, the last ends at its right. */
export function dayLabels(days: readonly string[]): ChartLabel[] {
  const n = days.length;
  if (n === 0) return [];
  const picks = [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  return picks.map((index) => ({
    text: formatUtcDay(days[index] as string),
    at: index === 0 ? 0 : index === n - 1 ? 100 : ((index + 0.5) / n) * 100,
    align: index === 0 ? 'start' : index === n - 1 ? 'end' : 'middle',
  }));
}

/** A y label's number: whole numbers up to 99,999, then the short Chinese form ("12万", "50亿"), so the gutter stays narrow. */
const compact = new Intl.NumberFormat('zh-CN', { notation: 'compact', maximumFractionDigits: 1 });
function tickText(value: number): string {
  return value < 100_000 ? formatNumber(Math.round(value)) : compact.format(value);
}

/** The value labels: 0, the half and the top, at their heights. */
export function valueLabels(top: number): ChartLabel[] {
  return [0, 0.5, 1].map((share) => ({ text: tickText(share * top), at: plotY(share * top, top), align: 'middle' }));
}

function consumerName(reg: Reg, consumer: UsageConsumer): string {
  return consumer.app !== null ? nameOf(reg, consumer.app) : (consumer.name ?? '—');
}

/** The bars (one per UTC day, today lighter), each day's baseline as a tick, high days marked, and the days in a table. */
function DailyHistory({ reg, history }: { reg: Reg; history: UsageHistory }) {
  const line = history.quota;
  const days = history.days;
  if (days.length === 0) {
    return <p className="empty">还没有这项额度的历史：每个 UTC 日结束后的第一次读取会记下前一天。</p>;
  }
  const top = Math.max(1, ...days.map((day) => Math.max(day.used ?? 0, day.baseline ?? 0)));
  const high = days.filter((day) => day.high && !day.partial);
  const label = `${QUOTA[line]}，${formatUtcDay(days[0]?.day ?? '')} 至 ${formatUtcDay(days.at(-1)?.day ?? '')}，最高 ${amount(line, Math.max(...days.map((day) => day.used ?? 0)))}${
    high.length > 0 ? `，${String(high.length)} 天偏高` : ''
  }`;
  const width = days.length * SLOT;
  return (
    <div className="panel usage-history">
      <div className="usage-chart" role="img" aria-label={label}>
        <div className="usage-plot">
          <svg viewBox={`0 0 ${String(width)} 100`} preserveAspectRatio="none" aria-hidden="true" focusable="false">
            {valueLabels(top).map((tick) => (
              <line
                key={tick.at}
                className={tick.at === 100 ? 'usage-axis' : 'usage-grid'}
                x1={0}
                x2={width}
                y1={tick.at}
                y2={tick.at}
              />
            ))}
            {days.map((day, index) => (
              <DayBar key={day.day} day={day} x={index * SLOT} top={top} line={line} />
            ))}
          </svg>
          {valueLabels(top).map((tick) => (
            <span key={tick.at} className="usage-ytick" style={{ top: `${String(tick.at)}%` }}>
              {tick.text}
            </span>
          ))}
        </div>
        <div className="usage-xticks">
          {dayLabels(days.map((day) => day.day)).map((tick) => (
            <span
              key={tick.text}
              className={`usage-xtick usage-xtick-${tick.align}`}
              style={{ left: `${String(tick.at)}%` }}
            >
              {tick.text}
            </span>
          ))}
        </div>
      </div>
      {/* Each key is one unbreakable item: a swatch never ends a line its word starts the next. */}
      <ul className="small muted usage-legend" aria-label="图例">
        <li>
          <span className="usage-key usage-key-bar" />
          当天用量
        </li>
        <li>
          <span className="usage-key usage-key-high" />
          偏高
        </li>
        <li>
          <span className="usage-key usage-key-explained" />
          有窗口
        </li>
        <li>
          <span className="usage-key usage-key-baseline" />
          基线
        </li>
        {history.first_day !== null ? <li>自 {formatUtcDay(history.first_day)} 起有记录</li> : null}
      </ul>
      <details className="more">
        <summary>逐日明细</summary>
        <div className="table-wrap">
          <table className="res-table" aria-label="逐日用量">
            <thead>
              <tr>
                <th scope="col">UTC 日</th>
                <th scope="col" className="num">
                  用量
                </th>
                <th scope="col" className="num">
                  基线
                </th>
                <th scope="col">主要来源</th>
              </tr>
            </thead>
            <tbody>
              {[...days].reverse().map((day) => (
                <tr key={day.day}>
                  <th scope="row">
                    {formatUtcDay(day.day)}
                    {day.partial ? '（今天到现在）' : ''}
                  </th>
                  <td className="num">
                    {day.used === null ? '—' : amount(line, day.used)}
                    {day.high && !day.partial ? (
                      <Pill tone={day.explained ? 'neutral' : 'warn'}>{day.explained ? '偏高（有窗口）' : '偏高'}</Pill>
                    ) : null}
                  </td>
                  <td className="num">{day.baseline === null ? '—' : amount(line, day.baseline)}</td>
                  <td>
                    {day.top.length === 0
                      ? '—'
                      : day.top
                          .map((consumer) => `${consumerName(reg, consumer)} ${amount(line, consumer.value)}`)
                          .join('、')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}

function DayBar({ day, x, top, line }: { day: UsageDay; x: number; top: number; line: QuotaResource }) {
  const gap = SLOT * 0.2;
  const kind = day.partial
    ? 'usage-bar-partial'
    : day.high
      ? day.explained
        ? 'usage-bar-explained'
        : 'usage-bar-high'
      : day.explained
        ? 'usage-bar-explained'
        : 'usage-bar';
  const title = `${formatUtcDay(day.day)}${day.partial ? '（今天到现在）' : ''}：${day.used === null ? '未知' : amount(line, day.used)}${
    day.baseline === null ? '' : `，基线 ${amount(line, day.baseline)}`
  }${day.explained ? '，有窗口' : ''}`;
  const y = day.used === null ? 100 : plotY(day.used, top);
  return (
    <g>
      {day.used !== null ? (
        <rect className={kind} x={x + gap / 2} y={y} width={SLOT - gap} height={Math.max(0, 100 - y)}>
          <title>{title}</title>
        </rect>
      ) : null}
      {day.baseline !== null ? (
        <line
          className="usage-baseline"
          x1={x}
          x2={x + SLOT}
          y1={plotY(day.baseline, top)}
          y2={plotY(day.baseline, top)}
        />
      ) : null}
    </g>
  );
}
