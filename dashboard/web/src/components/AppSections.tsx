/**
 * The sections of an app's page (docs/design.md "Home's pages"; DESIGN 4.10): 信号, 操作, 备份, 用量, 历史事项 and what
 * the registry says about the app. Each reads what Home already has: the app's last ops-v1 status (GetOpsView), its
 * entry's level (GetHomeView), its Workers' and resources' usage (GetCloudflareView) and its record (GetAppRecord: the
 * catalog's operations with their latest runs, and its items). The owner acts here only through the paths Home already
 * guards: the guard's shed (OverrideGuard), the canary (RunCanary) and the website sync (RequestWebsiteSync); every other
 * operation runs through an item's fix plan.
 */
import type { SecondCopy } from '@ziyixi/proto/common/backup/v1/backup_wire';
import type { AppBackup, AppRecord, AppOperation } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import type {
  AppDetail,
  AttentionItem,
  CloudflareView,
  EntryState,
  OpsSeverity,
  OpsStatus,
  OpsView,
  RegistryEntry,
  ResourceRow,
  WebsiteSyncStatus,
} from '../../../worker/src/api-types.ts';
import { toApiError } from '../api/client';
import { BACKUP_FACT_COUNTERS, type BackupState } from '../lib/backup';
import { statusLine } from '../lib/entry-status';
import { formatBytesDecimal, formatCpu, formatNumber, formatPercent, formatRelative, formatTime } from '../lib/format';
import {
  COPY_STATUS,
  HEALTH,
  SEVERITY,
  STATUS_SOURCE,
  appErrorLabel,
  copyFailureLabel,
  counterInfo,
  counterValue,
  isKnownCounter,
  modeInfo,
  type Tone,
} from '../lib/labels';
import { itemIdOf, RUN_STATE, runCodeLabel, TIER, undoLabel, VIA } from '../lib/ops-labels';
import { appHash, domainOf, entryOf, flowsOfEntry, resourceOf, type Reg } from '../lib/registry';
import { signalName } from '../lib/signals';
import { unreadUsage } from '../lib/usage';
import { routeHash } from '../router';
import { AttentionActions, SignalActions } from './AttentionActions';
import { itemText } from './AttentionStrip';
import { CanaryRun } from './CanaryRun';
import { GuardControl, GuardRule } from './GuardControls';
import { NewsletterConfigDetails } from './NewsletterConfigDetails';
import { ItemRecords } from './ItemRecords';
import { PersonalMcpDetails } from './PersonalMcpDetails';
import { keptReading } from './Quotas';
import { LevelMark } from './status';
import { Empty, Fact, Facts, Metrics, More, Notice, Pill, RawCounts, Row, Rows, Section, Table, Time } from './ui';
import { WebsiteSyncDetails } from './WebsiteSyncPanel';

/** A status older than this is marked as possibly outdated (the cron reads it every 30 minutes). */
const STATUS_STALE_MS = 60 * 60_000;

/** An ops-v1 app's own word on its health (its last status's `health`), beside the entry's level that Home judges. */
export function healthOf(status: OpsStatus): { label: string; tone: Tone } {
  return HEALTH[status.health] ?? { label: status.health, tone: 'neutral' };
}

/** Why the page's status may be old: the last read failed, or it is over an hour old; null when neither. */
function statusNotice(card: AppDetail | undefined, now: Date): 'unreachable' | 'stale' | null {
  if (card === undefined) return null;
  if (card.reachable === false) return 'unreachable';
  return card.status_at !== null && now.getTime() - new Date(card.status_at).getTime() > STATUS_STALE_MS
    ? 'stale'
    : null;
}

/** The notice of statusNotice. */
export function StatusNotices({ card, now }: { card: AppDetail | undefined; now: Date }) {
  const notice = statusNotice(card, now);
  if (card === undefined || notice === null) return null;
  if (notice === 'unreachable') {
    return (
      <Notice tone="danger">
        最近一次读取应用状态失败：{appErrorLabel(card.error ?? 'unavailable')}（连续 {card.consecutive_failures} 次）。
        {card.status_at ? <>下面是 {formatTime(card.status_at, now)} 的最后一次成功状态。</> : '还没有成功读取过状态。'}
      </Notice>
    );
  }
  return <Notice tone="warn">状态数据来自 {formatRelative(card.status_at ?? '', now)}，可能已过时。</Notice>;
}

// ---- 信号 ------------------------------------------------------------------------------------------------------

/** A signal as 信号 lists it: an ops-v1 status's (with its metrics) or the entry's top signals. */
interface Shown {
  readonly code: string;
  readonly severity: OpsSeverity;
  readonly since?: string | null;
  readonly metrics?: Readonly<Record<string, number>>;
}

/** The reasons the page's notices already say for an ops-v1 app (a failed read, an old status). */
const NOTICE_REASONS: ReadonlySet<string> = new Set(['unreachable', 'app_unreachable', 'stale']);

/**
 * The entry's own reason when Home's checks add one its signals do not show (a probe's failure, a Worker's error rate,
 * a degraded health without a signal), so the page never says less than its card and its reminder; null otherwise.
 */
function entryReason(
  state: EntryState | undefined,
  shown: readonly string[],
  card: AppDetail | undefined,
  now: Date,
): string | null {
  if (state === undefined || state.level === 'ok' || state.reason === null || state.reason === 'never_checked')
    return null;
  if (NOTICE_REASONS.has(state.reason) && statusNotice(card, now) !== null) return null;
  return shown.includes(state.reason) ? null : state.reason;
}

/** The details only some apps report: Personal MCP's and the newsletter's. */
function AppDetails({ reg, status, now }: { reg: Reg; status: NonNullable<AppDetail['status']>; now: Date }) {
  if (status.app === 'personal-mcp') return <PersonalMcpDetails status={status} now={now} />;
  if (status.app === 'newsletter') return <NewsletterConfigDetails reg={reg} status={status} now={now} />;
  return null;
}

/** One of Home's own conditions on its page, with its start and its controls. */
function OwnRow({ reg, item, now }: { reg: Reg; item: AttentionItem; now: Date }) {
  return (
    <Row
      title={itemText(reg, item)}
      aside={<Pill tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Pill>}
    >
      {item.since ? (
        <span className="small muted">
          开始于 <Time iso={item.since} now={now} />
        </span>
      ) : null}
      <AttentionActions reg={reg} item={item} />
    </Row>
  );
}

/** One active signal of an entry, with its start, its metrics and its reminder's controls. */
function SignalRow({ reg, signal, source, now }: { reg: Reg; signal: Shown; source: string; now: Date }) {
  return (
    <Row
      title={signalName(reg, source, signal.code)}
      aside={<Pill tone={SEVERITY[signal.severity].tone}>{SEVERITY[signal.severity].label}</Pill>}
    >
      {signal.since ? (
        <span className="small muted">
          开始于 <Time iso={signal.since} now={now} />
        </span>
      ) : null}
      {signal.metrics ? <Metrics metrics={signal.metrics} /> : null}
      <SignalActions reg={reg} source={source} code={signal.code} target={{ entry: source }} />
    </Row>
  );
}

/**
 * 信号: the app's active signals (each with its reminder's explanation and control), its modes and every counter; for
 * an entry Home checks by itself (a probe, Home's own), the signals its level comes from; for Home itself, its own
 * conditions (`own`: the strip's items of the source `dashboard`). The entry's own reason comes first when its signals
 * do not show it.
 */
export function SignalsSection({
  reg,
  entry,
  card,
  state,
  own,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  card: AppDetail | undefined;
  state: EntryState | undefined;
  /** Home's own page: its conditions, open and dismissed. */
  own?: readonly AttentionItem[];
  now: Date;
}) {
  const status = card?.status ?? null;
  if (entry.status_type === 'none') {
    return (
      <Section id="app-signals" title="信号">
        <Empty>这个应用没有接入监控，Home 不读它的状态。</Empty>
      </Section>
    );
  }
  const signals: readonly Shown[] = status?.signals ?? (own !== undefined ? [] : (state?.top_signals ?? []));
  const ownItems = own ?? [];
  const reason = entryReason(
    state,
    [...signals.map((signal) => signal.code), ...ownItems.map((item) => item.code)],
    card,
    now,
  );
  const empty = signals.length === 0 && ownItems.length === 0 && reason === null;
  return (
    <Section id="app-signals" title="信号">
      {status !== null ? <AppDetails reg={reg} status={status} now={now} /> : null}
      {empty ? (
        <Empty>
          {status === null && entry.status_type === 'ops_v1' ? '还没有读到这个应用的状态。' : '没有活动信号。'}
        </Empty>
      ) : (
        <Rows label="当前信号">
          {reason !== null && state !== undefined ? (
            <Row
              key={`reason:${reason}`}
              title={signalName(reg, entry.id, reason)}
              aside={<LevelMark level={state.level} />}
            >
              <SignalActions reg={reg} source={entry.id} code={reason} target={{ entry: entry.id }} />
            </Row>
          ) : null}
          {ownItems.map((item) => (
            <OwnRow reg={reg} key={item.name ?? `${item.source}:${item.code}`} item={item} now={now} />
          ))}
          {signals.map((signal) => (
            <SignalRow reg={reg} key={signal.code} signal={signal} source={entry.id} now={now} />
          ))}
        </Rows>
      )}
      {status !== null ? <Modes status={status} /> : null}
      {status !== null ? <Counters status={status} /> : null}
    </Section>
  );
}

function Modes({ status }: { status: OpsStatus }) {
  const modes = Object.entries(status.modes);
  if (modes.length === 0) return null;
  return (
    <div className="cluster" role="list" aria-label="运行模式">
      {modes.map(([mode, value]) => {
        const info = modeInfo(mode, value);
        return (
          <span key={mode} role="listitem">
            <Pill tone={info.usual ? 'neutral' : 'warn'}>
              {info.label}：{value ? '开' : '关'}
              {info.usual ? null : <span className="visually-hidden">（非常规）</span>}
            </Pill>
          </span>
        );
      })}
    </div>
  );
}

function Counters({ status }: { status: OpsStatus }) {
  // Personal MCP's counters are its connection's facts above; Newsletter's configuration clocks are in 内容配置; a
  // backup's verification and second copy are facts under 备份.
  if (status.app === 'personal-mcp') return null;
  const counters = Object.entries(status.counters).filter(
    ([key]) => (status.app !== 'newsletter' || !key.startsWith('newsletter_config_')) && !BACKUP_FACT_COUNTERS.has(key),
  );
  if (counters.length === 0) return null;
  const known = counters.filter(([key]) => isKnownCounter(key));
  // Every counter, behind one line: the signals above are what needs a look. One without a Chinese name only under 原始计数.
  return (
    <details className="more">
      <summary>全部计数（{String(counters.length)} 项）</summary>
      <Facts label="计数">
        {known.map(([key, value]) => (
          <Fact key={key} label={counterInfo(key).label}>
            {counterValue(key, value)}
          </Fact>
        ))}
      </Facts>
      <RawCounts entries={counters.filter(([key]) => !isKnownCounter(key))} />
    </details>
  );
}

// ---- 操作 ------------------------------------------------------------------------------------------------------

/**
 * An operation's latest runs (the ledger's: through items and commands). Where the owner has a direct control here (the
 * guard's shed, the canary), what they do with it is not a run, and the empty line says so.
 */
function RunsLine({ operation, direct, now }: { operation: AppOperation; direct: boolean; now: Date }) {
  if (operation.runs.length === 0)
    return <span className="small muted">{direct ? '还没有经事项或指令的运行。' : '还没有运行记录。'}</span>;
  return (
    <ul className="small" aria-label={`${operation.title}的最近运行`}>
      {operation.runs.map((run) => (
        <li key={run.run_id}>
          <span className="nowrap">{formatTime(run.at, now)}</span> · {VIA[run.via]} ·{' '}
          {RUN_STATE[run.state] ?? run.state}
          {run.code !== null ? (
            <span className="muted" title={run.code}>
              （{runCodeLabel(run.code)}）
            </span>
          ) : null}
          {run.item !== null ? (
            <>
              {' '}
              · <a href={routeHash({ view: 'items', item: itemIdOf(run.item) })}>{itemIdOf(run.item)}</a>
            </>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

/** Whether the owner has a direct control for `operation` on this page (the guard's shed, Home's canary). */
function hasDirect(entry: RegistryEntry, operation: string, ops: OpsView | undefined): boolean {
  return (
    (operation === 'shed' && ops?.guard.apps[entry.id] !== undefined) ||
    (operation === 'canary_run' && entry.status_type === 'self' && ops !== undefined)
  );
}

/**
 * The owner's direct controls while the record cannot be read: the guard's shed and Home's canary need only the ops view,
 * so they never wait for the catalog. Named as the catalog names them.
 */
function DirectControls({
  reg,
  entry,
  ops,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  ops: OpsView | undefined;
  now: Date;
}) {
  if (ops === undefined) return null;
  const shed = hasDirect(entry, 'shed', ops) ? (
    <GuardControl reg={reg} guard={ops.guard} app={entry.id} now={now} />
  ) : null;
  const canary = hasDirect(entry, 'canary_run', ops) ? <CanaryRun reg={reg} ops={ops} /> : null;
  if (shed === null && canary === null) return null;
  return (
    <Rows label="你在 Home 上能做的">
      {shed !== null ? <Row title="延后后台任务">{shed}</Row> : null}
      {canary !== null ? <Row title="运行金丝雀">{canary}</Row> : null}
    </Rows>
  );
}

/** What the owner does with an operation on Home, through the paths Home already guards; null for none. */
function OwnerPath({
  reg,
  entry,
  operation,
  ops,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  operation: AppOperation;
  ops: OpsView | undefined;
  now: Date;
}) {
  if (operation.id === 'shed' && ops?.guard.apps[entry.id])
    return <GuardControl reg={reg} guard={ops.guard} app={entry.id} now={now} rule={false} />;
  if (entry.status_type !== 'self') return null;
  switch (operation.id) {
    case 'canary_run':
      return ops ? <CanaryRun reg={reg} ops={ops} /> : null;
    case 'website_sync': {
      const site = entryOf(reg, 'notion-publish');
      return site ? (
        <a className="small" href={appHash(site.id)}>
          在「{site.name}」页立即同步 →
        </a>
      ) : null;
    }
    case 'refresh':
      return <span className="small muted">用页面右上角的「刷新」。</span>;
    case 'switch_quota_plan':
    case 'usage_window':
      return (
        <a className="small" href={routeHash({ view: 'usage' })}>
          在「用量」里做 →
        </a>
      );
    default:
      return null;
  }
}

/** 操作: the catalog's operations of the app, what each does and how it is undone, its latest runs and the owner's path. */
export function OperationsSection({
  reg,
  entry,
  record,
  ops,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  record: { data: AppRecord | undefined; error: unknown; isPending: boolean };
  ops: OpsView | undefined;
  now: Date;
}) {
  const operations = record.data?.operations ?? [];
  return (
    <Section id="app-operations" title="操作" note="Agent 按运维规则运行；其余经事项的修复方案批准后运行。">
      {record.isPending ? <div className="skeleton-line" aria-hidden="true" /> : null}
      {record.error ? <Notice tone="danger">无法读取操作：{toApiError(record.error).message}</Notice> : null}
      {record.error && record.data === undefined ? (
        <DirectControls reg={reg} entry={entry} ops={ops} now={now} />
      ) : null}
      {record.data && operations.length === 0 ? <Empty>这个应用没有登记操作。</Empty> : null}
      {operations.length > 0 ? (
        <Rows label="操作目录">
          {operations.map((operation) => (
            <Row
              key={operation.id}
              title={operation.title}
              aside={<Pill tone={operation.tier === 'T2' ? 'warn' : 'neutral'}>{TIER[operation.tier]}</Pill>}
            >
              <span className="small muted">
                {undoLabel(operation.undo, operation.until_max_hours)}
                {operation.per_utc_day !== null ? ` · 每天最多 ${String(operation.per_utc_day)} 次` : ''}
                {operation.home_only ? ' · 只能由你在 Home 上批准' : ''}
              </span>
              <OwnerPath reg={reg} entry={entry} operation={operation} ops={ops} now={now} />
              {/* The catalog's long description and the runs, folded: the row stays its title, tier and one line. */}
              <More summary={operation.runs.length > 0 ? `说明与最近 ${String(operation.runs.length)} 次运行` : '说明'}>
                <p className="small muted">{operation.description}</p>
                {operation.id === 'shed' && ops?.guard.apps[entry.id] ? <GuardRule guard={ops.guard} /> : null}
                <RunsLine operation={operation} direct={hasDirect(entry, operation.id, ops)} now={now} />
              </More>
            </Row>
          ))}
        </Rows>
      ) : null}
    </Section>
  );
}

// ---- 备份 ------------------------------------------------------------------------------------------------------

/** When the last complete backup was made; a dash while nobody knows, which is not 没有记录. */
export function LastBackup({ backup, now }: { backup: BackupState; now: Date }) {
  return (
    <Fact label="上次完整备份">
      {backup.at !== null ? <Time iso={backup.at} now={now} /> : backup.unread ? '—' : '没有记录'}
    </Fact>
  );
}

/**
 * 备份: the app's last complete backup as it reports it, then its second copy and newest verification as
 * GetBackupOverview answers them (`extra`; `unread` in their place until it does, nothing for what the app does not
 * report).
 */
export function BackupSection({
  backup,
  extra,
  unread,
  now,
}: {
  backup: BackupState;
  extra: AppBackup | undefined;
  unread: string | null;
  now: Date;
}) {
  return (
    <Section id="app-backup" title="备份" aside={<a href={routeHash({ view: 'backups' })}>全部备份 →</a>}>
      <Facts>
        <Fact label="状态">
          <Pill tone={backup.tone}>{backup.label}</Pill>
        </Fact>
        <LastBackup backup={backup} now={now} />
        <BackupExtraFacts extra={extra} unread={unread} lastBackupAt={backup.at} now={now} />
      </Facts>
      {backup.note !== null ? <p className="small muted">{backup.note}</p> : null}
    </Section>
  );
}

/**
 * A backup's second copy and newest verification as facts (GetBackupOverview's AppBackup, common.backup.v1's
 * BackupStatus), each only when reported: an app's copy once it made one or failed, Home's own always (未配置 without
 * the binding), a verification once one ended. A passed verification is 已校验，未演练: it read the backup back, no
 * restore was drilled. While the overview is not read both say so (`unread`): a missing row reads as none.
 */
export function BackupExtraFacts({
  extra,
  unread,
  lastBackupAt,
  now,
}: {
  extra: AppBackup | undefined;
  unread: string | null;
  lastBackupAt: string | null;
  now: Date;
}) {
  if (unread !== null)
    return (
      <>
        <Fact label="第二副本">{unread}</Fact>
        <Fact label="备份校验">{unread}</Fact>
      </>
    );
  const copy = extra?.backup?.second_copy ?? null;
  const verification = extra?.backup?.verification ?? null;
  const ended = verification?.end_time;
  const checked = verification?.backup_time;
  const older = checked !== undefined && lastBackupAt !== null && Date.parse(checked) < Date.parse(lastBackupAt);
  return (
    <>
      {copy !== null ? (
        <Fact label="第二副本">
          <CopyWords copy={copy} now={now} />
        </Fact>
      ) : null}
      {verification !== null && ended !== undefined ? (
        <Fact label="备份校验">
          {verification.result === 'passed' ? '已校验，未演练' : <span className="text-warn">校验未通过</span>} ·{' '}
          <Time iso={ended} now={now} />
          {older ? <span className="muted"> · 校验的不是最新一份</span> : null}
        </Fact>
      ) : null}
    </>
  );
}

/** A second copy in words: a failure or a state other than done first, then when its newest complete copy was made. */
function CopyWords({ copy, now }: { copy: SecondCopy; now: Date }) {
  const failed =
    copy.error_code !== undefined && copy.error_code !== '' ? `复制失败：${copyFailureLabel(copy.error_code)}` : null;
  const state =
    failed ?? (copy.state !== undefined && copy.state !== 'succeeded' ? (COPY_STATUS[copy.state] ?? copy.state) : null);
  const warn = failed !== null || copy.state === 'failed';
  const copied = copy.copy_time ?? null;
  return (
    <>
      {state !== null ? <span className={warn ? 'text-warn' : undefined}>{state}</span> : null}
      {copied !== null ? (
        <>
          {state !== null ? ' · 上一份 ' : null}
          <Time iso={copied} now={now} />
        </>
      ) : state === null ? (
        '还没有完整的副本'
      ) : null}
      {copy.stale === true ? <span className="text-warn">{copied !== null ? ' · 过旧' : '（已超过时限）'}</span> : null}
    </>
  );
}

// ---- 用量 ------------------------------------------------------------------------------------------------------

function resourceUse(row: ResourceRow): string {
  switch (row.kind) {
    case 'd1':
      return `读 ${formatNumber(row.rows_read ?? 0)} 行 · 写 ${formatNumber(row.rows_written ?? 0)} 行`;
    case 'do':
      return `请求 ${formatNumber(row.requests ?? 0)} · 读 ${formatNumber(row.rows_read ?? 0)} 行`;
    case 'r2':
      return `本月 A 类 ${formatNumber(row.class_a ?? 0)} · B 类 ${formatNumber(row.class_b ?? 0)}`;
  }
}

const KIND: Readonly<Record<ResourceRow['kind'], string>> = { d1: 'D1', do: 'Durable Objects', r2: 'R2' };

/**
 * 用量: today's (UTC) requests, errors and CPU of the app's Workers, and its storage resources: D1's and Durable
 * Objects' reads and writes today, R2's operations this month (the whole account is 用量's).
 */
export function UsageSection({
  reg,
  entry,
  cloudflare,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  cloudflare: CloudflareView | undefined;
  now: Date;
}) {
  const workers = cloudflare?.workers.filter((row) => entry.scripts.includes(row.script)) ?? [];
  const resources = cloudflare?.resources.filter((row) => row.entry === entry.id) ?? [];
  const unread = cloudflare === undefined ? null : unreadUsage(cloudflare.usage, now);
  const first = entry.scripts[0];
  // Durable Objects have no size here, so only D1's and R2's can be an earlier reading.
  const sizeOf = (row: ResourceRow): string => {
    if (row.size_bytes === null || row.size_bytes === undefined) return '—';
    const kept = keptReading(cloudflare?.usage.rows.find(({ id }) => id === `${row.kind}_storage`));
    return `${formatBytesDecimal(row.size_bytes)}${kept === null ? '' : `（${kept}）`}`;
  };
  return (
    <Section
      id="app-usage"
      title="用量"
      note="今天（UTC）的数字；R2 的操作按月计，是本月的。"
      aside={
        <a href={routeHash(first === undefined ? { view: 'usage' } : { view: 'usage', script: first })}>
          在「用量」查看 →
        </a>
      }
    >
      {cloudflare === undefined ? <div className="skeleton-line" aria-hidden="true" /> : null}
      {cloudflare !== undefined && workers.length === 0 && (unread !== null || resources.length === 0) ? (
        <Empty>{unread ?? '这个应用今天没有 Worker 或存储的用量记录'}。</Empty>
      ) : null}
      {workers.length > 0 ? (
        <Table
          caption="Worker"
          columns={[
            { label: 'Worker' },
            { label: '请求', num: true },
            { label: '错误', num: true },
            { label: 'CPU p99', num: true },
          ]}
          rows={workers.map((row) => ({
            key: row.script,
            cells: [
              <code key="script">{row.script}</code>,
              formatNumber(row.requests),
              `${formatNumber(row.errors)}${row.error_percent === null ? '' : `（${formatPercent(row.error_percent)}）`}`,
              row.cpu_p99_us === null ? '—' : formatCpu(row.cpu_p99_us),
            ],
          }))}
        />
      ) : null}
      {resources.length > 0 ? (
        <Table
          caption="存储"
          columns={[{ label: '存储' }, { label: '大小', num: true }, { label: '用了多少', num: true }]}
          rows={resources.map((row) => ({
            key: `${row.kind}:${row.id}`,
            cells: [
              <span key="name">
                {resourceOf(reg, row.resource)?.name ?? row.id} <span className="muted">· {KIND[row.kind]}</span>
              </span>,
              sizeOf(row),
              resourceUse(row),
            ],
          }))}
        />
      ) : null}
    </Section>
  );
}

// ---- 历史事项 ------------------------------------------------------------------------------------------------------

/** 历史事项: the app's items in any state, newest first, as 事项's lines without the app's name. */
export function ItemsSection({
  reg,
  record,
  now,
}: {
  reg: Reg;
  record: { data: AppRecord | undefined; error: unknown; isPending: boolean };
  now: Date;
}) {
  const items = record.data?.items ?? [];
  return (
    <Section id="app-items" title="历史事项" aside={<a href={routeHash({ view: 'items' })}>全部事项 →</a>}>
      {record.isPending ? <div className="skeleton-line" aria-hidden="true" /> : null}
      {record.error ? <Notice tone="danger">无法读取事项：{toApiError(record.error).message}</Notice> : null}
      {record.data && items.length === 0 ? <Empty>这个应用还没有事项。</Empty> : null}
      {items.length > 0 ? (
        <ItemRecords reg={reg} items={items} now={now} label="这个应用的事项" withApp={false} />
      ) : null}
      {record.data && record.data.items_omitted > 0 ? (
        <p className="small muted">还有 {String(record.data.items_omitted)} 条更早的事项。</p>
      ) : null}
    </Section>
  );
}

// ---- 关于 ------------------------------------------------------------------------------------------------------

/**
 * What the registry says about the app: its group and its kind, where its status comes from, whether Cloudflare Access guards it,
 * its Workers, its host and the flows it takes part in.
 */
export function AboutSection({ reg, entry }: { reg: Reg; entry: RegistryEntry }) {
  const kind = reg.entry_groups.find((candidate) => candidate.id === entry.group);
  const flows = flowsOfEntry(reg, entry.id);
  return (
    <Section id="app-about" title="这个应用">
      <Facts>
        <Fact label="组">{domainOf(reg, entry.id)?.name ?? '未分组'}</Fact>
        <Fact label="类型">{kind?.name ?? entry.group}</Fact>
        <Fact label="状态来源">{STATUS_SOURCE[entry.status_type] ?? entry.status_type}</Fact>
        {entry.access ? <Fact label="登录">经 Cloudflare Access</Fact> : null}
        <Fact label="Worker">
          {entry.scripts.length > 0 ? entry.scripts.map((script) => <code key={script}>{script} </code>) : '—'}
        </Fact>
        {entry.host !== null ? <Fact label="地址">{entry.host}</Fact> : null}
        {flows.length > 0 ? (
          <Fact label="参与的流程">
            <span className="cluster">
              {flows.map((flow) => (
                <a key={flow.id} href={routeHash({ view: 'flows', flow: flow.id })}>
                  {flow.name}
                </a>
              ))}
            </span>
          </Fact>
        ) : null}
      </Facts>
    </Section>
  );
}

/** The notion-publish page's sync: its status and the owner's 立即同步 (RequestWebsiteSync). */
export function WebsiteSyncSection({ status, now }: { status: WebsiteSyncStatus | undefined; now: Date }) {
  return (
    <Section id="app-website-sync" title="内容同步">
      <WebsiteSyncDetails status={status} now={now} />
    </Section>
  );
}

/**
 * The entry's level as its card says it (statusLine), with its reason when it is not ok: Home's own judgement, the
 * same for every entry (an ops-v1 app's own word on its health sits beside it).
 */
export function EntryLevel({
  reg,
  entry,
  state,
  now,
}: {
  reg: Reg;
  entry: RegistryEntry;
  state: EntryState | undefined;
  now: Date;
}) {
  const line = statusLine(reg, entry, state, now);
  if (line === null) return null;
  return (
    <span className="cluster">
      <LevelMark level={line.level} word={line.word} />
      {state !== undefined && state.level !== 'ok' && line.detail ? <span className="small">{line.detail}</span> : null}
    </span>
  );
}
