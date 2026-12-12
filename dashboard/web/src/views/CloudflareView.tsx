import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  CPU_HINT_US,
  CPU_LIMIT_US,
  DRIFT_UTC_HOUR,
  ERROR_RATE_CRITICAL_PERCENT,
  ERROR_RATE_MIN_REQUESTS,
  ERROR_RATE_WARN_PERCENT,
  WORKERS_QUERY_LIMIT,
  type CloudflareView as CloudflareViewData,
  type Drift,
  type QuotaPlan,
  type ResourceRow,
  type WorkerRow,
} from '../../../worker/src/api-types.ts';
import { DriftCategory, DriftCategorySchema } from '@ziyixi/proto/dashboard/ui/v1/cloudflare_view_pb';
import { wireEnum } from '@ziyixi/proto/wire-json';
import { ApiError } from '../api/client';
import { useRefreshCloudflare, useSwitchQuotaPlan } from '../api/queries';
import { QuotaGroups } from '../components/QuotaBars';
import { UsagePanel } from '../components/UsagePanel';
import { LevelMark } from '../components/status';
import { Button, More, Notice, Time } from '../components/ui';
import {
  formatBytesDecimal,
  formatClock,
  refreshDeclinedText,
  refreshWaitText,
  formatCpu,
  formatDayHour,
  formatNumber,
  formatPercent,
  formatUtcDay,
} from '../lib/format';
import {
  DRIFT_CATEGORY,
  DRIFT_STATUS,
  QUOTA,
  USAGE_STATUS,
  driftErrorLabel,
  driftFindingText,
  guardReasonLabel,
  usageErrorLabel,
} from '../lib/labels';
import {
  appHash,
  flowOf,
  guardedEntries,
  nameOf,
  resourceOf,
  unclassifiedLabel,
  unregisteredLabel,
  workerOf,
  type Reg,
} from '../lib/registry';

/** Configuration categories in the IDL's order; account history is displayed separately. */
const DRIFT_CATEGORIES = wireEnum(DriftCategorySchema, DriftCategory).names.filter(
  (category) => category !== 'account_changes',
);

function errorText(error: unknown): string {
  if (error instanceof ApiError) return error.requestId ? `${error.message}（请求 ${error.requestId}）` : error.message;
  return '刷新失败，请稍后重试';
}

/** Refresh usage and advance the bounded drift check, at most once a minute. */
function RefreshUsage({ data, now }: { data: CloudflareViewData; now: Date }) {
  const refresh = useRefreshCloudflare();
  const [message, setMessage] = useState<string | null>(null);
  const [clock, setClock] = useState(() => Date.now());
  const nextAt = new Date(data.refresh.next_refresh_at).getTime();
  const waiting = nextAt > Math.max(clock, now.getTime());

  useEffect(() => {
    const delay = nextAt - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => setClock(Date.now()), delay + 50);
    return () => window.clearTimeout(timer);
  }, [nextAt]);

  function run() {
    setMessage(null);
    refresh.mutate(undefined, {
      onSuccess: (fresh) => {
        if (!fresh.refresh.refreshed) {
          setMessage(refreshDeclinedText(fresh.refresh.next_refresh_at, new Date()));
          return;
        }
        setMessage(fresh.drift.in_progress ? '用量已刷新，配置核验进行中。' : '用量已刷新，配置核验状态见下方。');
      },
      onError: (error) => setMessage(`刷新失败：${errorText(error)}`),
    });
  }

  return (
    <div className="cf-refresh">
      <Button
        onClick={run}
        disabled={refresh.isPending || waiting}
        aria-describedby="cf-refresh-note"
        className="btn-outline-accent"
      >
        <RefreshCw size={15} aria-hidden="true" className={refresh.isPending ? 'spin' : undefined} />
        {refresh.isPending ? '正在刷新…' : '刷新用量与配置'}
      </Button>
      {/* The rule is the button's description; it shows only while the button waits for its window. */}
      <span id="cf-refresh-note" className={waiting ? 'small muted' : 'visually-hidden'}>
        {waiting
          ? refreshWaitText(data.refresh.next_refresh_at, new Date(Math.max(clock, now.getTime())))
          : '至少间隔 60 秒'}
      </span>
      <p className="small refresh-message" role="status" aria-live="polite">
        {message}
      </p>
    </div>
  );
}

function UsageNotices({ data, now }: { data: CloudflareViewData; now: Date }) {
  const usage = data.usage;
  return (
    <>
      {usage.status === 'not_configured' ? (
        <Notice tone="warn">
          未配置 Cloudflare 用量查询令牌（CF_ANALYTICS_TOKEN），无法显示用量，也不会自动降载。
        </Notice>
      ) : null}
      {usage.last_error && usage.status !== 'not_configured' ? (
        <Notice tone={usage.status === 'ok' ? 'info' : 'danger'}>
          {usage.status === 'ok' ? '上一次获取失败，已在之后成功：' : '获取用量失败：'}
          {usageErrorLabel(usage.last_error)}
          {usage.consecutive_failures > 0 ? `（连续 ${usage.consecutive_failures} 次）` : null}
          {usage.last_error_at ? (
            <>
              ，<Time iso={usage.last_error_at} now={now} />
            </>
          ) : null}
          。
          {usage.status !== 'ok'
            ? `${usage.rows.length > 0 ? '下方为上次成功获取的数据。' : ''}没有最新用量时不会自动进入降载。`
            : null}
        </Notice>
      ) : null}
      {usage.unclassified_r2_operations > 0 ? (
        <Notice tone="info">
          有 {formatNumber(usage.unclassified_r2_operations)} 次 R2 操作不在文档列出的类别中，已按 A 类计入。
        </Notice>
      ) : null}
    </>
  );
}

function statusParts(exceeded?: number, disconnected?: number, exception?: number): string[] {
  const parts: string[] = [];
  if (exceeded !== undefined && exceeded > 0) parts.push(`超资源 ${formatNumber(exceeded)}`);
  if (disconnected !== undefined && disconnected > 0) parts.push(`断开 ${formatNumber(disconnected)}`);
  if (exception !== undefined && exception > 0) parts.push(`异常 ${formatNumber(exception)}`);
  return parts;
}

function errorCell(row: WorkerRow): { text: string; note: string | null } {
  const text = `${formatNumber(row.errors)}${row.error_percent === null ? '' : ` · ${formatPercent(row.error_percent)}`}`;
  const statuses = statusParts(row.exceeded_resources, row.client_disconnected, row.script_exception);
  const notes: string[] = [];
  if (statuses.length > 0) notes.push(statuses.join(' · '));
  if (row.error_percent === null && row.requests > 0) notes.push(`样本太少（< ${ERROR_RATE_MIN_REQUESTS} 次），不判定`);
  return { text, note: notes.length > 0 ? notes.join('；') : null };
}

function CpuCell({ row, plan }: { row: WorkerRow; plan: QuotaPlan }) {
  if (row.cpu_p99_us === null) return <span className="muted">—</span>;
  if (plan === 'paid') {
    return (
      <span className="cpu">
        <span className="cpu-text">
          p50 {row.cpu_p50_us === null ? '—' : formatCpu(row.cpu_p50_us)} / p99 {formatCpu(row.cpu_p99_us)}
        </span>
        <span className="cpu-short" aria-hidden="true">
          p99 {formatCpu(row.cpu_p99_us)}
        </span>
      </span>
    );
  }
  const width = Math.min(100, (row.cpu_p99_us / CPU_LIMIT_US) * 100);
  const near = row.cpu_p99_us > CPU_HINT_US;
  return (
    <span className="cpu">
      <span className="cpu-text">
        p50 {row.cpu_p50_us === null ? '—' : formatCpu(row.cpu_p50_us)} / p99 {formatCpu(row.cpu_p99_us)}
      </span>
      <span className="cpu-short" aria-hidden="true">
        p99 {formatCpu(row.cpu_p99_us)}
      </span>
      <span
        className={`cpu-bar${near ? ' cpu-bar-near' : ''}`}
        role="img"
        aria-label={`CPU p99 ${formatCpu(row.cpu_p99_us)}，Free 上限 10 ms${near ? '，接近上限' : ''}`}
      >
        <span className="cpu-fill" style={{ width: `${width}%` }} />
        <span className="cpu-mark" style={{ left: `${(CPU_HINT_US / CPU_LIMIT_US) * 100}%` }} title="8 ms" />
      </span>
      {near ? <span className="small cpu-hint">接近 Free 10 ms</span> : null}
    </span>
  );
}

function lastActive(row: WorkerRow, now: Date): string {
  if (row.last_active_hour) return formatDayHour(row.last_active_hour, now);
  return row.requests > 0 ? '今天' : `今天无请求 · 上次 ${formatUtcDay(row.last_seen_day)}`;
}

type SortKey = 'errors' | 'requests' | 'cpu' | 'subrequests';

const SORT_VALUE: Readonly<Record<SortKey, (row: WorkerRow) => number>> = {
  errors: (row) => row.errors,
  requests: (row) => row.requests,
  cpu: (row) => row.cpu_p99_us ?? -1,
  subrequests: (row) => row.subrequests,
};

/**
 * The rows in the chosen order. The default (错误, descending) is the Worker's order: errors first,
 * then requests; every order falls back to requests, then the name, so it is stable.
 */
export function sortWorkers(rows: readonly WorkerRow[], key: SortKey, descending: boolean): WorkerRow[] {
  const value = SORT_VALUE[key];
  const sign = descending ? -1 : 1;
  return [...rows].sort(
    (a, b) => sign * (value(a) - value(b)) || b.requests - a.requests || a.script.localeCompare(b.script),
  );
}

/** A column header that re-sorts the table; `aria-sort` on the sorted one. */
function SortHeader({
  label,
  column,
  sort,
  onSort,
  className,
}: {
  label: string;
  column: SortKey;
  sort: { key: SortKey; descending: boolean };
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = sort.key === column;
  return (
    <th
      role="columnheader"
      scope="col"
      className={className}
      aria-sort={active ? (sort.descending ? 'descending' : 'ascending') : 'none'}
    >
      <button type="button" className="sort-button" onClick={() => onSort(column)}>
        {label}
        <span aria-hidden="true" className="sort-arrow">
          {active ? (sort.descending ? '↓' : '↑') : ''}
        </span>
      </button>
    </th>
  );
}

function WorkersTable({
  reg,
  data,
  focus,
  now,
  plan,
}: {
  reg: Reg;
  data: CloudflareViewData;
  focus?: string;
  now: Date;
  plan: QuotaPlan;
}) {
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'errors', descending: true });
  const onSort = (key: SortKey) =>
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: true }));
  const rows = sortWorkers(data.workers, sort.key, sort.descending);
  const unavailable = data.usage.status === 'unavailable' || data.usage.status === 'not_configured';
  const total = rows.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      errors: sum.errors + row.errors,
      subrequests: sum.subrequests + row.subrequests,
      doRequests: sum.doRequests + (row.do_requests ?? 0),
    }),
    { requests: 0, errors: 0, subrequests: 0, doRequests: 0 },
  );

  useEffect(() => {
    if (!focus) return;
    document.getElementById(`worker-${focus}`)?.scrollIntoView?.({ block: 'center' });
  }, [focus]);

  return (
    <section className="cf-section" aria-labelledby="workers-title">
      <h2 id="workers-title">Worker · {rows.length} 个（自动发现）</h2>
      {data.workers_omitted > 0 ? (
        <Notice tone="neutral">
          另有 {data.workers_omitted} 个近 30 天出现过的 Worker 未列出：今天有请求的全部在表中，其余按最近出现时间列出前{' '}
          {rows.length} 个。
        </Notice>
      ) : null}
      {data.workers_truncated ? (
        <Notice tone="info">查询结果达到 {WORKERS_QUERY_LIMIT} 行上限，列表可能不完整。</Notice>
      ) : null}
      {focus && !rows.some((row) => row.script === focus) ? (
        <Notice tone="neutral">
          没有 Worker <code>{focus}</code> 的数据：它最近 30 天没有请求，或还没有被发现。
        </Notice>
      ) : null}
      {rows.length === 0 ? (
        <p className="empty">
          {unavailable
            ? '用量数据无法获取，暂时没有 Worker 的指标。'
            : '今天还没有 Worker 的请求数据。新 Worker 第一次有请求就会出现在这里。'}
        </p>
      ) : (
        <div className="panel table-wrap">
          {/* eslint-disable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role -- The
              phone layout sets `display` on the table's elements, which drops their table semantics in browsers; the
              explicit table roles keep them. */}
          <table className="workers" role="table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader" scope="col">
                  Worker
                </th>
                <th role="columnheader" scope="col">
                  所属应用 / 流程
                </th>
                <SortHeader label="今日请求" column="requests" sort={sort} onSort={onSort} className="num" />
                <SortHeader label="错误" column="errors" sort={sort} onSort={onSort} />
                <SortHeader
                  label={plan === 'paid' ? 'CPU p50 / p99' : 'CPU p50 / p99（上限 10 ms）'}
                  column="cpu"
                  sort={sort}
                  onSort={onSort}
                />
                <SortHeader label="子请求" column="subrequests" sort={sort} onSort={onSort} className="num" />
                <th role="columnheader" scope="col" className="num">
                  DO 请求
                </th>
                <th role="columnheader" scope="col">
                  最近有请求
                </th>
                <th role="columnheader" scope="col" className="phone-only">
                  更多
                </th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {rows.map((row) => {
                const worker = workerOf(reg, row.script);
                const flows = (worker?.flows ?? []).map((id) => flowOf(reg, id)?.name ?? id);
                const errors = errorCell(row);
                const alarm = row.level === 'warning' || row.level === 'critical';
                return (
                  <tr
                    key={row.script}
                    id={`worker-${row.script}`}
                    role="row"
                    className={focus === row.script ? 'row-focus' : undefined}
                    aria-current={focus === row.script ? 'true' : undefined}
                  >
                    <th role="rowheader" scope="row" data-label="Worker">
                      <code>{row.script}</code>
                    </th>
                    <td role="cell" data-label="所属应用">
                      {row.entry ? (
                        <span className="worker-app">{nameOf(reg, row.entry)}</span>
                      ) : (
                        <span className="tag tag-unregistered" title="在注册表中登记后可归入应用">
                          未登记
                        </span>
                      )}
                      {flows.length > 0 ? (
                        <span className="flow-tags">
                          {flows.map((name) => (
                            <span key={name} className="flow-tag">
                              {name}
                            </span>
                          ))}
                        </span>
                      ) : null}
                    </td>
                    <td role="cell" data-label="今日请求" className="num strong">
                      {formatNumber(row.requests)}
                    </td>
                    <td role="cell" data-label="错误">
                      <span className={row.errors > 0 ? 'strong' : undefined}>{errors.text}</span>
                      {alarm ? <LevelMark level={row.level} size={10} className="worker-level" /> : null}
                      {errors.note ? <span className="small muted cell-note">{errors.note}</span> : null}
                    </td>
                    <td role="cell" data-label="CPU">
                      <CpuCell row={row} plan={plan} />
                    </td>
                    <td role="cell" data-label="子请求" className="num">
                      {formatNumber(row.subrequests)}
                    </td>
                    <td role="cell" data-label="DO 请求" className="num">
                      {row.do_requests === null ? '—' : formatNumber(row.do_requests)}
                      {(() => {
                        const doStatuses = statusParts(
                          row.do_exceeded_resources,
                          row.do_client_disconnected,
                          row.do_script_exception,
                        );
                        if (doStatuses.length > 0)
                          return <span className="small muted cell-note">{doStatuses.join(' · ')}</span>;
                        return row.do_errors ? (
                          <span className="small muted cell-note">错误 {formatNumber(row.do_errors)}</span>
                        ) : null;
                      })()}
                    </td>
                    <td role="cell" data-label="最近有请求">
                      {lastActive(row, now)}
                    </td>
                    {/* Phone: the card's second line is 请求 · 错误 · p99; the rest is behind this disclosure. */}
                    <td role="cell" className="phone-only worker-more">
                      <details className="more">
                        <summary>
                          更多<span className="visually-hidden">：{row.script}</span>
                        </summary>
                        <dl className="worker-more-list">
                          {flows.length > 0 ? (
                            <>
                              <dt>流程</dt>
                              <dd>{flows.join('、')}</dd>
                            </>
                          ) : null}
                          <dt>子请求</dt>
                          <dd>{formatNumber(row.subrequests)}</dd>
                          <dt>DO 请求</dt>
                          <dd>{row.do_requests === null ? '—' : formatNumber(row.do_requests)}</dd>
                          <dt>最近有请求</dt>
                          <dd>{lastActive(row, now)}</dd>
                          {errors.note ? (
                            <>
                              <dt>错误说明</dt>
                              <dd>{errors.note}</dd>
                            </>
                          ) : null}
                        </dl>
                      </details>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot role="rowgroup">
              <tr role="row">
                <th role="rowheader" scope="row">
                  合计
                </th>
                <td role="cell" className="cell-empty" />
                <td role="cell" data-label="今日请求" className="num">
                  {formatNumber(total.requests)}
                </td>
                <td role="cell" data-label="错误">
                  {formatNumber(total.errors)}
                </td>
                <td role="cell" className="cell-empty" />
                <td role="cell" data-label="子请求" className="num">
                  {formatNumber(total.subrequests)}
                </td>
                <td role="cell" data-label="DO 请求" className="num">
                  {formatNumber(total.doRequests)}
                </td>
                <td role="cell" className="cell-empty" />
                <td role="cell" className="cell-empty phone-only" />
              </tr>
            </tfoot>
          </table>
          {/* eslint-enable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */}
        </div>
      )}
      <More>
        <p className="small muted">
          错误率在今日请求 ≥ {ERROR_RATE_MIN_REQUESTS} 时判定：≥ {ERROR_RATE_WARN_PERCENT}% 需关注，≥{' '}
          {ERROR_RATE_CRITICAL_PERCENT}% 故障。
          {plan === 'free'
            ? 'CPU 条满格为 Free 的 10 ms，刻度线为 8 ms。'
            : '当前为 Workers Paid，默认单次 CPU 上限为 30 s（不按 Free 10 ms 标注）。'}
          实际资源清单包含没有请求的 Worker；未写进注册表的当前资源标为“未登记”。
        </p>
      </More>
    </section>
  );
}

/**
 * 配置漂移 (design-v2.md §10): the live account against the state generated from the committed
 * configs, once a day. Names, types and flags only; the Worker never sends a value.
 */
function DriftPanel({ drift, now }: { drift: Drift; now: Date }) {
  const count = (category: (typeof DRIFT_CATEGORIES)[number]): number => drift.counts[category] ?? 0;
  const total = DRIFT_CATEGORIES.reduce((sum, category) => sum + count(category), 0);
  // Older completed snapshots used `drift` for account history alone.
  const state = drift.status === 'ok' || drift.status === 'drift' ? (total > 0 ? 'drift' : 'ok') : drift.status;
  const status = DRIFT_STATUS[state];
  const findings = drift.findings.filter((finding) => finding.category !== 'account_changes');
  const accountChanges = drift.findings.filter((finding) => finding.category === 'account_changes');
  const configOmitted = total - findings.length;
  const accountOmitted = (drift.counts.account_changes ?? 0) - accountChanges.length;
  return (
    <section className="cf-section" aria-labelledby="drift-title">
      <h2 id="drift-title">配置漂移</h2>
      <div className="panel drift">
        <p className="drift-status">
          <LevelMark level={status.level} word={state === 'drift' ? `${status.label}：${total} 处` : status.label} />
          {drift.checked_at ? (
            <span className="small muted">
              {' '}
              · 上次完成检查 <Time iso={drift.checked_at} now={now} />
            </span>
          ) : null}
          {drift.in_progress ? (
            <span className="small muted"> · 配置核验进行中{drift.checked_at ? '，下方为上次完成的结果' : ''}</span>
          ) : null}
        </p>
        {drift.status === 'not_configured' ? (
          <Notice tone="warn">未配置 Cloudflare API 令牌（CF_ANALYTICS_TOKEN），无法检查配置漂移。</Notice>
        ) : null}
        {drift.last_error ? (
          <Notice tone={drift.consecutive_failed_days > 0 ? 'danger' : 'info'}>
            {drift.consecutive_failed_days > 0 ? '检查失败：' : '今天的检查遇到错误，会在之后的定时任务中重试：'}
            {driftErrorLabel(drift.last_error)}
            {drift.consecutive_failed_days > 0 ? `（连续 ${drift.consecutive_failed_days} 天）` : null}
            {drift.last_error_at ? (
              <>
                ，<Time iso={drift.last_error_at} now={now} />
              </>
            ) : null}
            。{drift.checked_at ? '下方为上次完成的检查结果。' : ''}
          </Notice>
        ) : null}
        {drift.zones_unchecked > 0 ? (
          <Notice tone="info">
            有 {drift.zones_unchecked} 个区域的路由无法读取（该区域没有任何自定义域名可确定它）。
          </Notice>
        ) : null}
        {drift.truncated ? <Notice tone="info">线上列表超过检查上限，结果只覆盖了一部分。</Notice> : null}
        {drift.checked_at ? (
          <ul className="drift-counts" aria-label="各类差异">
            {DRIFT_CATEGORIES.map((category) => (
              <li key={category} className={count(category) > 0 ? 'strong' : 'muted'}>
                {DRIFT_CATEGORY[category]} {count(category)}
              </li>
            ))}
          </ul>
        ) : null}
        {findings.length > 0 ? (
          <div className="table-wrap">
            <table className="res-table drift-findings" aria-label="配置差异">
              <thead>
                <tr>
                  <th scope="col">类别</th>
                  <th scope="col">Worker</th>
                  <th scope="col">名称</th>
                  <th scope="col">差异</th>
                </tr>
              </thead>
              <tbody>
                {findings.map((finding) => (
                  <tr key={`${finding.category}:${finding.script}:${finding.name}:${finding.kind}`}>
                    <td>{DRIFT_CATEGORY[finding.category]}</td>
                    <td>{finding.category === 'scripts' ? '—' : <code>{finding.script}</code>}</td>
                    <th scope="row">
                      <code>{finding.name}</code>
                    </th>
                    <td>{driftFindingText(finding)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : null}
        {configOmitted > 0 ? <p className="small muted">另有 {configOmitted} 处配置差异未列出。</p> : null}
        <section className="subsection" aria-labelledby="account-changes-title">
          <h3 id="account-changes-title">最近账户操作</h3>
          <p className="small muted">
            已完成检查读取的历史账户操作，不表示当前配置差异。
            {drift.checked_at ? (
              <>
                {' '}
                读取于 <Time iso={drift.checked_at} now={now} />。
              </>
            ) : null}
          </p>
          {drift.audit_unchecked ? (
            <Notice tone="warn">
              令牌读不了账号审计日志（需要 Account Settings Read），这次没有读取账户操作历史。
            </Notice>
          ) : null}
          {accountChanges.length > 0 ? (
            <div className="table-wrap">
              <table className="res-table drift-findings" aria-label="账户操作历史">
                <thead>
                  <tr>
                    <th scope="col">资源</th>
                    <th scope="col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {accountChanges.map((finding) => (
                    <tr key={`${finding.script}:${finding.name}`}>
                      <th scope="row">
                        <code>{finding.name}</code>
                      </th>
                      <td>{driftFindingText(finding)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
          {accountChanges.length === 0 && !drift.audit_unchecked ? (
            <p className="small muted">
              {drift.checked_at ? '此历史窗口内没有账户操作记录。' : '完成检查后显示账户操作历史。'}
            </p>
          ) : null}
          {accountOmitted > 0 ? <p className="small muted">另有 {accountOmitted} 组账户操作未列出。</p> : null}
        </section>
      </div>
      <More>
        <p className="small muted">
          每天 {String(DRIFT_UTC_HOUR).padStart(2, '0')}:00 UTC 起检查一次 {drift.desired_workers} 个 Worker：Worker
          列表、自定义域名、区域路由、定时触发、绑定与密钥名称、workers.dev
          与预览开关，以及个人值是否都是密钥。期望状态由各应用提交的 wrangler.toml
          与部署脚本生成；只比较名称、类型与开关，不读取、不显示任何值。账户操作历史来自审计日志，包含通过控制台、wrangler
          登录等方式进行的写操作，按来源和资源汇总，不含查询操作。具体操作者和地址请到 Cloudflare
          的审计日志里查看。「刷新用量与配置」也会推进配置核验，完整检查可能需要多次刷新。
        </p>
      </More>
    </section>
  );
}

function resourceName(reg: Reg, row: ResourceRow): { name: string; registered: boolean; script?: string } {
  const def = resourceOf(reg, row.resource);
  if (def) return { name: def.name, registered: true, script: def.script };
  if (row.kind === 'r2' && row.id === 'unclassified') return { name: unclassifiedLabel('r2'), registered: true };
  return { name: unregisteredLabel(row.kind, row.id), registered: false };
}

function ResourceTable({
  reg,
  kind,
  rows,
  doStorage,
}: {
  reg: Reg;
  kind: ResourceRow['kind'];
  rows: readonly ResourceRow[];
  doStorage: number | null;
}) {
  const title = { d1: 'D1 数据库', do: 'Durable Objects', r2: 'R2 存储桶' }[kind];
  const headingId = `res-${kind}`;
  const items = rows.filter((row) => row.kind === kind);
  return (
    <section className="panel res" aria-labelledby={headingId}>
      <h3 id={headingId}>{title}</h3>
      {items.length === 0 ? (
        <p className="small muted res-empty">暂无数据。</p>
      ) : (
        <div className="table-wrap">
          <table className="res-table">
            <thead>
              <tr>
                <th scope="col">{kind === 'd1' ? '数据库' : kind === 'do' ? '类（所在 Worker）' : '存储桶'}</th>
                <th scope="col">所属应用</th>
                {kind === 'd1' ? (
                  <>
                    <th scope="col" className="num">
                      大小
                    </th>
                    <th scope="col" className="num">
                      今日读
                    </th>
                    <th scope="col" className="num">
                      今日写
                    </th>
                  </>
                ) : kind === 'do' ? (
                  <>
                    <th scope="col" className="num">
                      今日请求
                    </th>
                    <th scope="col" className="num">
                      今日写入行
                    </th>
                  </>
                ) : (
                  <>
                    <th scope="col" className="num">
                      大小
                    </th>
                    <th scope="col" className="num">
                      本月 A
                    </th>
                    <th scope="col" className="num">
                      本月 B
                    </th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((row) => {
                const named = resourceName(reg, row);
                return (
                  <tr key={`${row.kind}:${row.id}`} className={named.registered ? undefined : 'row-muted'}>
                    <th scope="row">
                      <span
                        className={named.registered ? 'res-name' : 'res-name muted'}
                        title={named.registered ? undefined : row.id}
                      >
                        {named.name}
                      </span>
                      {named.script ? <code className="res-script">{named.script}</code> : null}
                    </th>
                    <td>{row.entry ? nameOf(reg, row.entry) : '—'}</td>
                    {row.kind === 'd1' ? (
                      <>
                        <td className="num">{row.size_bytes === null ? '—' : formatBytesDecimal(row.size_bytes)}</td>
                        <td className="num">{formatNumber(row.rows_read)}</td>
                        <td className="num">{formatNumber(row.rows_written)}</td>
                      </>
                    ) : row.kind === 'do' ? (
                      <>
                        <td className="num">{row.requests === null ? '—' : formatNumber(row.requests)}</td>
                        <td className="num">{formatNumber(row.rows_written)}</td>
                      </>
                    ) : (
                      <>
                        <td className="num">{row.size_bytes === null ? '—' : formatBytesDecimal(row.size_bytes)}</td>
                        <td className="num">{formatNumber(row.class_a)}</td>
                        <td className="num">{formatNumber(row.class_b)}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {kind === 'do' ? (
        <p className="small muted res-note">
          存储只有账户总量{doStorage === null ? '' : `（${formatBytesDecimal(doStorage)}）`}，见上方“存储”额度。
        </p>
      ) : null}
    </section>
  );
}

function GuardLine({ reg, data, plan }: { reg: Reg; data: CloudflareViewData; plan: QuotaPlan }) {
  const { desired, thresholds } = data.guard;
  const top = data.usage.rows
    .filter((row) => row.guard_trigger && row.percent !== null)
    .sort((a, b) => (b.percent ?? 0) - (a.percent ?? 0))[0];
  // One line of facts; on a phone it wraps, and no wrapped line starts with its separator (base.css .dots).
  return (
    <section className="panel guard-line" aria-labelledby="guard-title">
      <h2 id="guard-title">非关键后台工作</h2>
      <div className="dots-wrap">
        <ul className="dots">
          <li>
            {Object.values(data.guard.apps).some((app) => (app.desired ?? desired).level === 'shed') ? (
              <LevelMark level="held" word="降载中" />
            ) : (
              <LevelMark level="ok" word="未降载" />
            )}
          </li>
          {desired.reason ? <li>{guardReasonLabel(desired.reason)}</li> : null}
          {top ? (
            <li>
              最高：{QUOTA[top.id]} {formatPercent(top.percent ?? 0)}
            </li>
          ) : null}
          <li>
            {plan === 'paid'
              ? 'Workers Paid 月度含额只提醒（≥ 80% 或预计超额），不自动降载日常服务'
              : `${thresholds.shed_percent}% 自动降载 / ${thresholds.clear_percent}% 解除`}
          </li>
          {guardedEntries(reg, data.guard).map((id) => {
            const app = data.guard.apps[id];
            const applied = app?.state
              ? app.state.level === (app.desired ?? desired).level
                ? '已生效'
                : '未生效'
              : '状态未知';
            return (
              <li key={id}>
                <a href={appHash(id)}>{nameOf(reg, id)}</a> {applied}
                {app?.last_error ? '（上次下发失败）' : ''}
              </li>
            );
          })}
          <li className="muted">在各应用页调整</li>
        </ul>
      </div>
    </section>
  );
}

/**
 * 用量 `#/usage[/worker/<script>]` (formerly Cloudflare 监控, `#/cloudflare`): allowances, then the usage history's forecasts, daily
 * history and windows (UsagePanel), Workers, drift, resources, the guard.
 */
export function CloudflareView({
  registry,
  cloudflare,
  focus,
  now,
}: {
  registry: Reg;
  cloudflare: CloudflareViewData;
  focus?: string;
  now: Date;
}) {
  const usage = cloudflare.usage;
  const activePlan: QuotaPlan = usage.plan ?? 'free';
  const [previewPlan, setPreviewPlan] = useState<QuotaPlan | null>(null);
  const [planMessage, setPlanMessage] = useState<string | null>(null);
  const switchPlan = useSwitchQuotaPlan();
  const viewingPlan: QuotaPlan = previewPlan ?? activePlan;
  const displayedRows = viewingPlan === activePlan ? usage.rows : (usage.alternate_rows ?? usage.rows);
  const status = USAGE_STATUS[usage.status];
  const statusLevel =
    usage.status === 'ok'
      ? 'ok'
      : usage.status === 'stale' || usage.status === 'not_configured'
        ? 'warning'
        : 'critical';
  return (
    <div className="view view-cloudflare">
      <h1 className="visually-hidden">用量</h1>
      <div className="cf-status">
        <div>
          <p className="cf-source">
            数据来自 Cloudflare GraphQL ·{' '}
            {usage.fetched_at ? (
              <>
                获取于 <time dateTime={usage.fetched_at}>{formatClock(usage.fetched_at)}</time>
                {usage.day ? <span className="muted nowrap">（统计日 {formatUtcDay(usage.day)}，UTC）</span> : null}
              </>
            ) : (
              '还没有成功获取过用量数据'
            )}{' '}
            {activePlan === 'paid' && usage.billing_period_start && usage.billing_period_end ? (
              <span className="muted">
                · 当前账期 {formatUtcDay(usage.billing_period_start)} – {formatUtcDay(usage.billing_period_end)}
                （UTC）{' '}
              </span>
            ) : null}
            · <LevelMark level={statusLevel} word={status.label} size={10} />
          </p>
        </div>
        <RefreshUsage data={cloudflare} now={now} />
      </div>
      <UsageNotices data={cloudflare} now={now} />

      <section className="cf-section" aria-labelledby="quota-title">
        <h2 id="quota-title">账户额度</h2>
        <div className="quota-plan-bar">
          <div className="quota-plan-controls">
            <div className="segmented" role="group" aria-label="配额视图">
              <button
                type="button"
                className={`seg-btn${viewingPlan === 'paid' ? ' is-active' : ''}`}
                aria-pressed={viewingPlan === 'paid'}
                onClick={() => {
                  setPlanMessage(null);
                  setPreviewPlan('paid');
                }}
              >
                Workers Paid（月度含额）
              </button>
              <button
                type="button"
                className={`seg-btn${viewingPlan === 'free' ? ' is-active' : ''}`}
                aria-pressed={viewingPlan === 'free'}
                onClick={() => {
                  setPlanMessage(null);
                  setPreviewPlan('free');
                }}
              >
                Workers Free（每日限额）
              </button>
            </div>
            <span className="small muted">
              当前生效：
              <strong>{activePlan === 'paid' ? 'Workers Paid（月度含额）' : 'Workers Free（每日限额）'}</strong>
              {viewingPlan !== activePlan ? '（正在预览另一视图，告警与规则仍按生效套餐计算）' : null}
            </span>
          </div>
          {viewingPlan !== activePlan ? (
            <Button
              onClick={() => {
                setPlanMessage(null);
                switchPlan.mutate(viewingPlan, {
                  onSuccess: (fresh) => {
                    setPreviewPlan(null);
                    const next = fresh.usage.plan ?? viewingPlan;
                    setPlanMessage(
                      `已将生效套餐切换为 ${next === 'paid' ? 'Workers Paid（月度含额）' : 'Workers Free（每日限额）'}，告警与降载状态已重新计算。`,
                    );
                  },
                  onError: (error) => setPlanMessage(`切换套餐失败：${errorText(error)}`),
                });
              }}
              disabled={switchPlan.isPending}
              className="btn-outline-accent"
            >
              {switchPlan.isPending ? '正在切换…' : '设为生效套餐'}
            </Button>
          ) : null}
        </div>
        {planMessage ? (
          <p className="small refresh-message" role="status" aria-live="polite">
            {planMessage}
          </p>
        ) : null}
        <More>
          <p className="small muted">
            {viewingPlan === 'paid'
              ? `告警按生效套餐计算；账期月度含额只提醒、不自动降载日常服务。Workers Paid 按订阅账期累计（${usage.billing_period_start && usage.billing_period_end ? `${formatUtcDay(usage.billing_period_start)} – ${formatUtcDay(usage.billing_period_end)}（UTC），` : ''}跨自然月不清零）。月度包含量已用 ≥ 80% 或线性估算 ≥ 100% 时出提醒，不让日常应用降载；超出套餐包含量后，Workers / Durable Objects 会被账户消费上限全部拦截到账期结束。Workers AI 每天 1 万 neurons 以内免费，超出按量计费。`
              : '告警与自动降载按生效套餐计算。Workers Free 达到 80% 的每日项目或每月 R2 配额会让应用自动降载；Workers AI neurons 除外：超出每日免费额度只会让 AI 调用失败到 00:00 UTC，降载也减少不了它，所以只提醒并显示剩余量。“按当前速度线性估算”只是把已用量按已过时间等比放大，不是预测：每日项目与 Paid 账期前 3 小时内不估算，自然月项目在第 1 个 UTC 日内不估算。'}
          </p>
        </More>
        {displayedRows.length > 0 ? (
          <QuotaGroups
            rows={displayedRows}
            reg={registry}
            plan={viewingPlan}
            billingStart={usage.billing_period_start}
            billingEnd={usage.billing_period_end}
          />
        ) : (
          <p className="empty">还没有用量数据。</p>
        )}
      </section>

      <UsagePanel reg={registry} now={now} />

      <WorkersTable reg={registry} data={cloudflare} focus={focus} now={now} plan={activePlan} />

      {cloudflare.historical_workers?.length ? (
        <section className="cf-section" aria-label="历史 Worker 用量">
          <h2>历史 Worker 用量</h2>
          <p className="small muted">以下统计名称没有对应的当前账户资源；保留历史用量，不计入当前 Worker 数量。</p>
          <ul>
            {cloudflare.historical_workers.map((worker) => (
              <li key={worker.script}>
                <code>{worker.script}</code> · 当前无对应资源 · 今日请求 {worker.requests}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <DriftPanel drift={cloudflare.drift} now={now} />

      <section className="cf-section" aria-labelledby="res-title">
        <h2 id="res-title">存储与资源</h2>
        <div className="res-grid">
          {(['d1', 'do', 'r2'] as const).map((kind) => (
            <ResourceTable
              key={kind}
              reg={registry}
              kind={kind}
              rows={cloudflare.resources}
              doStorage={cloudflare.do_storage_bytes}
            />
          ))}
        </div>
        <p className="small muted">名称来自注册表；找不到对应登记的资源显示“未登记”和 ID 前 8 位。</p>
      </section>

      <GuardLine reg={registry} data={cloudflare} plan={activePlan} />
    </div>
  );
}
