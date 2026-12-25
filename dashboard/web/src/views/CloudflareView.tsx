import type { Fact } from '@ziyixi/ui-charts';
import { Facts } from '@ziyixi/ui-charts/react';
import { RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import {
  ERROR_RATE_CRITICAL_PERCENT,
  ERROR_RATE_MIN_REQUESTS,
  ERROR_RATE_WARN_PERCENT,
  WORKERS_QUERY_LIMIT,
  type CloudflareView as CloudflareViewData,
  type ResourceRow,
  type WorkerRow,
} from '../../../worker/src/api-types.ts';
import { ApiError } from '../api/client';
import { useRefreshCloudflare, useUsageHistory } from '../api/queries';
import { DriftPanel } from '../components/DriftPanel';
import { keptReading, QuotaTables } from '../components/Quotas';
import { UsageBoard, type UsagePick } from '../components/UsageBoard';
import { UsageDetail } from '../components/UsageDetail';
import { UsageWindows } from '../components/UsageWindows';
import { Parts } from '../components/Parts';
import { Button, More, Notice, Time } from '../components/ui';
import {
  formatBytesDecimal,
  refreshDeclinedText,
  refreshWaitText,
  formatCpu,
  formatDayHour,
  formatDayTime,
  formatNumber,
  formatPercent,
  formatUtcDay,
} from '../lib/format';
import { QUOTA, USAGE_STATUS, usageErrorLabel } from '../lib/labels';
import {
  appHash,
  flowOf,
  nameOf,
  resourceOf,
  unclassifiedLabel,
  unregisteredLabel,
  workerOf,
  type Reg,
} from '../lib/registry';
import { coloursOf, requestsBy, unreadUsage } from '../lib/usage';

const DAY_MS = 86_400_000;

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
        // A refresh answers although the read itself failed: then it says so (UsageNotices has the reason).
        const usage = fresh.usage.last_error === null ? '用量已刷新' : '这次没读到新的用量';
        setMessage(`${usage}，${fresh.drift.in_progress ? '配置核验进行中' : '配置核验状态见明细'}。`);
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
          未配置 Cloudflare 用量查询令牌（CF_ANALYTICS_TOKEN），无法显示用量。
        </Notice>
      ) : null}
      {usage.last_error && usage.status !== 'not_configured' ? (
        <Notice tone={usage.status === 'ok' ? 'warn' : 'danger'}>
          {usage.status === 'ok' ? '最近一次读取用量失败：' : '获取用量失败：'}
          {usageErrorLabel(usage.last_error)}
          {usage.consecutive_failures > 0 ? `（连续 ${usage.consecutive_failures} 次）` : null}
          {usage.last_error_at ? (
            <>
              ，<Time iso={usage.last_error_at} now={now} />
            </>
          ) : null}
          。{usage.rows.length > 0 ? '下方为上次成功获取的数据。' : ''}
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

function CpuCell({ row }: { row: WorkerRow }) {
  if (row.cpu_p99_us === null) return <span className="muted">—</span>;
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
  return rows.toSorted(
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

/** A Worker's app (or 未登记) and its flows, in its row. */
function WorkerApps({ reg, row, flows }: { reg: Reg; row: WorkerRow; flows: readonly string[] }) {
  return (
    <>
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
    </>
  );
}

/** Why a Worker's Durable Object requests failed, if they did: the statuses, else the count of errors. */
function DoRequestsNote({ row }: { row: WorkerRow }) {
  const doStatuses = statusParts(row.do_exceeded_resources, row.do_client_disconnected, row.do_script_exception);
  if (doStatuses.length > 0) return <span className="small muted cell-note">{doStatuses.join(' · ')}</span>;
  return row.do_errors ? <span className="small muted cell-note">错误 {formatNumber(row.do_errors)}</span> : null;
}

/** Phone: the card's second line is 请求 · 错误 · p99; the rest is behind this disclosure. */
function WorkerMore({
  row,
  flows,
  errors,
  now,
}: {
  row: WorkerRow;
  flows: readonly string[];
  errors: { text: string; note: string | null };
  now: Date;
}) {
  return (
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
  );
}

/** What the table of Workers shows: its rows in their order, the sort, the Worker in focus and the time. */
interface WorkersGridProps {
  reg: Reg;
  rows: readonly WorkerRow[];
  sort: { key: SortKey; descending: boolean };
  onSort: (key: SortKey) => void;
  focus?: string;
  now: Date;
}

/** The Workers in a table with their totals; on a phone each row is a card. */
function WorkersGrid({ reg, rows, sort, onSort, focus, now }: WorkersGridProps) {
  const total = rows.reduce(
    (sum, row) => ({
      requests: sum.requests + row.requests,
      errors: sum.errors + row.errors,
      subrequests: sum.subrequests + row.subrequests,
      doRequests: sum.doRequests + (row.do_requests ?? 0),
    }),
    { requests: 0, errors: 0, subrequests: 0, doRequests: 0 },
  );
  /* eslint-disable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role -- The phone
     layout sets `display` on the table's elements, which drops their table semantics in browsers; the explicit table
     roles keep them. */
  return (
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
            label="CPU p50 / p99"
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
                <WorkerApps reg={reg} row={row} flows={flows} />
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
                <CpuCell row={row} />
              </td>
              <td role="cell" data-label="子请求" className="num">
                {formatNumber(row.subrequests)}
              </td>
              <td role="cell" data-label="DO 请求" className="num">
                {row.do_requests === null ? '—' : formatNumber(row.do_requests)}
                <DoRequestsNote row={row} />
              </td>
              <td role="cell" data-label="最近有请求">
                {lastActive(row, now)}
              </td>
              {/* Phone: the card's second line is 请求 · 错误 · p99; the rest is behind this disclosure. */}
              <td role="cell" className="phone-only worker-more">
                <WorkerMore row={row} flows={flows} errors={errors} now={now} />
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
  );
  /* eslint-enable jsx-a11y/no-redundant-roles, jsx-a11y/no-interactive-element-to-noninteractive-role */
}

function WorkersTable({
  reg,
  data,
  focus,
  now,
}: {
  reg: Reg;
  data: CloudflareViewData;
  focus?: string;
  now: Date;
}) {
  const [sort, setSort] = useState<{ key: SortKey; descending: boolean }>({ key: 'errors', descending: true });
  const onSort = (key: SortKey) =>
    setSort((current) => (current.key === key ? { key, descending: !current.descending } : { key, descending: true }));
  const rows = sortWorkers(data.workers, sort.key, sort.descending);
  const unavailable = data.usage.status === 'unavailable' || data.usage.status === 'not_configured';
  useEffect(() => {
    if (!focus) return;
    document.getElementById(`worker-${focus}`)?.scrollIntoView?.({ block: 'center' });
  }, [focus]);

  return (
    <section className="cf-section" aria-labelledby="workers-title">
      <h3 id="workers-title">Worker · {rows.length} 个（自动发现）</h3>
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
          <WorkersGrid reg={reg} rows={rows} sort={sort} onSort={onSort} focus={focus} now={now} />
        </div>
      )}
      <More>
        <p className="small muted">
          错误率在今日请求 ≥ {ERROR_RATE_MIN_REQUESTS} 时判定：≥ {ERROR_RATE_WARN_PERCENT}% 需关注，≥{' '}
          {ERROR_RATE_CRITICAL_PERCENT}% 故障。
          单次 CPU 默认上限为 30 s。实际资源清单包含没有请求的 Worker；未写进注册表的当前资源标为“未登记”。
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
  kept,
}: {
  reg: Reg;
  kind: ResourceRow['kind'];
  rows: readonly ResourceRow[];
  doStorage: number | null;
  /** When the sizes were read, if not by the newest answer (keptReading). */
  kept: string | null;
}) {
  const title = { d1: 'D1 数据库', do: 'Durable Objects', r2: 'R2 存储桶' }[kind];
  const headingId = `res-${kind}`;
  const items = rows.filter((row) => row.kind === kind);
  return (
    <section className="panel res" aria-labelledby={headingId}>
      <h4 id={headingId}>{title}</h4>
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
          存储只有账户总量
          {doStorage === null ? '' : `（${formatBytesDecimal(doStorage)}${kept === null ? '' : `，${kept}`}）`}
          ，见上方“存储”额度。
        </p>
      ) : kept === null ? null : (
        <p className="small muted res-note">大小是{kept}：今天（UTC）还没有新的。</p>
      )}
    </section>
  );
}

/** 套餐: the allowances of the plan in numbers, and what happens past them. */
function PlanPart({ usage }: { usage: CloudflareViewData['usage'] }) {
  return (
    <section className="cf-section" aria-labelledby="quota-title">
      <h3 id="quota-title">套餐和额度</h3>
      <More>
        <p className="small muted">
          月度包含量已用 ≥ 80% 或照现在的速度到账期末会用完时出提醒。超出包含量后，Workers / Durable Objects
          会被账户消费上限全部拦截到账期结束。Workers AI 每天 1 万 neurons 以内免费，超出按量计费。账期前 3 小时内不估算。
        </p>
      </More>
      {usage.rows.length > 0 ? <QuotaTables rows={usage.rows} /> : <p className="empty">还没有用量数据。</p>}
    </section>
  );
}

/** The usage of Workers the account no longer has: kept as history, not counted among the current Workers. */
function HistoricalWorkers({ workers }: { workers: CloudflareViewData['historical_workers'] }) {
  if (!workers?.length) return null;
  return (
    <section className="cf-section" aria-label="历史 Worker 用量">
      <h3>历史 Worker 用量</h3>
      <p className="small muted">以下统计名称没有对应的当前账户资源；保留历史用量，不计入当前 Worker 数量。</p>
      <ul>
        {workers.map((worker) => (
          <li key={worker.script}>
            <code>{worker.script}</code> · 当前无对应资源 · 今日请求 {worker.requests}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** 存储与资源: the D1 databases, the Durable Object namespaces and the R2 buckets, each in its table. */
function ResourcesSection({ registry, cloudflare }: { registry: Reg; cloudflare: CloudflareViewData }) {
  return (
    <section className="cf-section" aria-labelledby="res-title">
      <h3 id="res-title">存储与资源</h3>
      <div className="res-grid">
        {(['d1', 'do', 'r2'] as const).map((kind) => (
          <ResourceTable
            key={kind}
            reg={registry}
            kind={kind}
            rows={cloudflare.resources}
            doStorage={cloudflare.do_storage_bytes}
            kept={keptReading(cloudflare.usage.rows.find((row) => row.id === `${kind}_storage`))}
          />
        ))}
      </div>
      <p className="small muted">名称来自注册表；找不到对应登记的资源显示“未登记”和 ID 前 8 位。</p>
    </section>
  );
}

/** The plan, its billing period and how long it lasts, what will not last to its end, and how fresh the numbers are. */
function usageFacts(usage: CloudflareViewData['usage'], now: Date): Fact[] {
  const { billing_period_start: start, billing_period_end: end } = usage;
  const over = usage.rows.filter((row) => (row.projected_percent ?? 0) >= 100).map((row) => QUOTA[row.id]);
  // The period's last day is spent whole: it ends at the next day's start.
  const left = end == null ? null : Math.ceil((Date.parse(`${end}T00:00:00Z`) + DAY_MS - now.getTime()) / DAY_MS);
  const status = USAGE_STATUS[usage.status];
  return [
    { name: '套餐', value: 'Workers Paid' },
    ...(start != null && end != null
      ? [{ name: '账期', value: `${formatUtcDay(start)} 到 ${formatUtcDay(end)}` }]
      : []),
    ...(left !== null ? [{ name: '还剩', value: `${String(Math.max(0, left))} 天` }] : []),
    {
      name: '预计',
      value: over.length > 0 ? `${over.join('、')}会超` : unreadUsage(usage, now) === null ? '都够用' : '—',
    },
    {
      name: '读取于',
      value:
        usage.fetched_at === null
          ? '还没有读到过'
          : `${formatDayTime(usage.fetched_at, now)}${usage.status === 'ok' ? '' : `，${status.label}`}`,
    },
  ];
}

/** The days 每天的请求 shows. */
const BOARD_DAYS = 28;

/**
 * 用量 `#/usage[/worker/<script>]` (docs/design.md §20; formerly `#/cloudflare`): the plan's facts, the allowances, whose
 * requests they are and every day's requests on the first screen, each opening its window; under it the Workers, the
 * resources, the configuration check, the windows of expected usage and the plan, one at a time.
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
  const { usage, workers } = cloudflare;
  const history = useUsageHistory('workers_requests', BOARD_DAYS, true);
  const [picked, setPicked] = useState<UsagePick | null>(null);
  const days = history.data?.days;
  const named = useMemo(
    () => new Set(coloursOf(registry, days ?? [], requestsBy(registry, workers)).keys()),
    [registry, days, workers],
  );
  return (
    <div className="view view-charts view-cloudflare">
      <h1 className="visually-hidden">用量</h1>
      <div className="cf-status">
        <Facts items={usageFacts(usage, now)} />
        <RefreshUsage data={cloudflare} now={now} />
      </div>
      <UsageNotices data={cloudflare} now={now} />
      {history.isError && history.data === undefined ? (
        <Notice tone="danger">读不到每天的用量：{errorText(history.error)}</Notice>
      ) : null}
      <UsageBoard
        reg={registry}
        rows={usage.rows}
        workers={workers}
        history={history.data}
        onPick={setPicked}
      />
      <Parts
        key={focus ?? ''}
        first="workers"
        parts={[
          {
            id: 'workers',
            label: 'Worker',
            body: (
              <>
                <WorkersTable reg={registry} data={cloudflare} focus={focus} now={now} />
                <HistoricalWorkers workers={cloudflare.historical_workers} />
              </>
            ),
          },
          {
            id: 'resources',
            label: '资源',
            body: <ResourcesSection registry={registry} cloudflare={cloudflare} />,
          },
          { id: 'drift', label: '配置核对', body: <DriftPanel drift={cloudflare.drift} now={now} /> },
          {
            id: 'windows',
            label: '预期窗口',
            body: <UsageWindows windows={history.data?.windows ?? []} now={now} />,
          },
          {
            id: 'plan',
            label: '套餐',
            body: <PlanPart usage={usage} />,
          },
        ]}
      />
      {picked === null ? null : (
        <UsageDetail
          reg={registry}
          pick={picked}
          rows={usage.rows}
          workers={workers}
          days={days ?? []}
          named={named}
            now={now}
          onPick={setPicked}
          onClose={() => setPicked(null)}
        />
      )}
    </div>
  );
}
