import { Board, Facts as Line, Panel } from '@ziyixi/ui-charts/react';
import { DateField, Segmented, dayOf, shiftDay } from '@ziyixi/ui-kit';
import { ChevronLeft, ShieldAlert } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  OpsInbox,
  OpsItem,
  OpsItemSummary,
  OpsPlanOption,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { api, toApiError, type ItemsShown } from '../api/client';
import { useOpsItem, useOpsItems, type useOpsInbox } from '../api/queries';
import {
  ActivityRecords,
  ChangesLine,
  IncidentCard,
  PasskeyActivityLine,
  standingOf,
  SwitchRows,
  timelineAt,
} from '../components/OpsCards';
import { ItemRecords } from '../components/ItemRecords';
import { ItemsPast, ItemSteps, listHash } from '../components/ItemsBoard';
import { Parts, type Part } from '../components/Parts';
import { ActionMessage, attempt, ConfirmAction, type Outcome } from '../components/OpsActions';
import { PageUnread, ReadAgain } from '../components/PageRead';
import {
  Button,
  Card,
  Column,
  Columns,
  Empty,
  Fact,
  Facts,
  Filters,
  More,
  Notice,
  Pill,
  RawCounts,
  Row,
  Rows,
  Time,
} from '../components/ui';
import { formatNumber, formatTime } from '../lib/format';
import { signalName } from '../lib/signals';
import { canaryCodeLabel, counterInfo, counterValue, isKnownCounter, SEVERITY } from '../lib/labels';
import {
  activityLabel,
  CLOSE_REASONS,
  failedJobs,
  INCIDENTS,
  ITEM_FILTERS,
  ITEM_STATE,
  namedMetrics,
  optionLabel,
  PLAN_TYPE,
  refusalText,
  runCodeLabel,
  RUN_STATE,
  VERIFY,
  VIA,
} from '../lib/ops-labels';
import { lastDays } from '../lib/overview';
import { domainsOf, nameOf, sourceHash, type Reg } from '../lib/registry';
import { routeHash } from '../router';

type InboxQuery = ReturnType<typeof useOpsInbox>;

/** Home's own reminders: how many are open, and their list with its controls. */
interface Reminders {
  readonly count: number;
  readonly body: ReactNode;
}

/**
 * 事项 `#/items` (docs/design.md "Home's pages"; DESIGN 4.3, 4.10): the way an item takes and how many stand at each step,
 * the items of two weeks on one time axis, the items themselves as lines narrowed by state and by group, and under 明细
 * the two switches, what the agent did lately and Home's own reminders. One item in full at `#/items/M-17` with the
 * owner's decisions. Everything an agent wrote is plain text, marked once as the agent's; every refusal is its closed
 * code as a sentence. The owner's passkeys are on Home's own page (应用 › 个人控制台).
 */
export function ItemsView({
  registry,
  item,
  state,
  domain,
  inbox,
  reminders,
  now,
}: {
  registry: Reg;
  item: string | undefined;
  state: string | undefined;
  /** Only this group's apps (Domain.id). */
  domain: string | undefined;
  /** The inbox's query (the app shell's, which also asks what waits for the owner). */
  inbox: InboxQuery;
  /** Home's own reminders, with their controls. */
  reminders: Reminders;
  now: Date;
}) {
  const shown: ItemsShown = {
    state: (state ?? null) as ItemsShown['state'],
    domain: (domain ?? null) as ItemsShown['domain'],
  };
  if (item !== undefined)
    return (
      <div className="view">
        <ItemDetail key={item} reg={registry} id={item} now={now} />
      </div>
    );
  return <ItemsPage reg={registry} shown={shown} inbox={inbox} reminders={reminders} now={now} />;
}

const loaded = (query: ReturnType<typeof useOpsItems>): OpsItemSummary[] =>
  query.data?.pages.flatMap((page) => page.ops_items) ?? [];

/**
 * Reads a list on, page after page, while its last item can still be one of the days from `from` on: those that ended
 * come by when they did, the last one first. Whether every such item is read.
 */
function useReadBack(list: ReturnType<typeof useOpsItems>, from: number): boolean {
  const { data, hasNextPage, isFetching, isError, fetchNextPage } = list;
  const last = loaded(list).at(-1);
  const more = hasNextPage && last !== undefined && Date.parse(last.state_at) >= from;
  // By `data` too: a page that came at once is never drawn as being fetched, and the next one still has to follow.
  useEffect(() => {
    if (data !== undefined && more && !isFetching && !isError) void fetchNextPage();
  }, [data, more, isFetching, isError, fetchNextPage]);
  return data !== undefined && !more;
}

/** The open items and the ones that ended since `from`, closed or harmless; undefined until every one of them is read. */
function usePastItems(domain: ItemsShown['domain'], from: number) {
  const open = useOpsItems({ state: null, domain }, true);
  const closed = useOpsItems({ state: 'closed', domain }, true);
  const harmless = useOpsItems({ state: 'harmless', domain }, true);
  // The open ones come by number, so only all of their pages are enough.
  const whole = [useReadBack(open, 0), useReadBack(closed, from), useReadBack(harmless, from)].every(Boolean);
  const items = useMemo(
    () =>
      whole
        ? [open.data, closed.data, harmless.data].flatMap((list) => list?.pages ?? []).flatMap((page) => page.ops_items)
        : undefined,
    [whole, open.data, closed.data, harmless.data],
  );
  return { items, failed: open.isError || closed.isError || harmless.isError };
}

function ItemsPage({
  reg,
  shown,
  inbox,
  reminders,
  now,
}: {
  reg: Reg;
  shown: ItemsShown;
  inbox: InboxQuery;
  reminders: Reminders;
  now: Date;
}) {
  const data = inbox.data;
  // The chart's clock is the answer's: it repaints when the inbox is read again, not every few seconds.
  const generated = data?.generated_at;
  const at = useMemo(() => (generated === undefined ? new Date() : new Date(generated)), [generated]);
  const past = usePastItems(shown.domain, lastDays(at)[0]?.from ?? 0);
  return (
    <div className="view view-charts">
      <h1 className="visually-hidden">事项</h1>
      <Standing inbox={inbox} now={now} />
      {data === undefined || data.incidents.length === 0 ? null : (
        <div className="stack">
          {data.incidents.map((incident) => (
            <IncidentCard key={incident.name} incident={incident} now={now} />
          ))}
        </div>
      )}
      <ItemSteps inbox={data} shown={shown} />
      <Board>
        <ItemsPast reg={reg} {...past} activity={data?.activity ?? NO_ACTIVITY} now={at} />
        <ItemList reg={reg} shown={shown} inbox={data} now={now} />
        <Parts parts={partsOf(reg, data, reminders, now)} first={reminders.count > 0 ? 'reminders' : 'switches'} />
      </Board>
    </div>
  );
}

const NO_ACTIVITY: OpsInbox['activity'] = [];

/** 明细: the switches, what is in effect because of them, what the agent did, and Home's own reminders. */
function partsOf(reg: Reg, data: OpsInbox | undefined, reminders: Reminders, now: Date): Part[] {
  const reminded = {
    id: 'reminders',
    label: reminders.count === 0 ? '提醒' : `提醒 ${String(reminders.count)}`,
    body: reminders.body,
  };
  if (data === undefined) return [reminded];
  const passkeys = data.passkey_activity ?? [];
  return [
    {
      id: 'switches',
      label: '开关',
      body: (
        <div className="stack">
          <ChangesLine reg={reg} changes={data.changes} switches={data.switches} now={now} />
          <SwitchRows switches={data.switches} />
        </div>
      ),
    },
    {
      id: 'activity',
      label: 'Agent 最近处理的',
      body: <ActivityRecords reg={reg} activity={data.activity} />,
    },
    reminded,
    ...(passkeys.length === 0
      ? []
      : [{ id: 'passkeys', label: '通行密钥', body: <PasskeyActivityLine reg={reg} activity={passkeys} now={now} /> }]),
  ];
}

/** The agent's health in one line, or why the inbox cannot be read. */
function Standing({ inbox, now }: { inbox: InboxQuery; now: Date }) {
  const data = inbox.data;
  if (data !== undefined) return <Line items={standingOf(data, now)} />;
  return inbox.isError ? (
    <div className="load-error">
      <Notice tone="danger" alert>
        无法读取事项：{toApiError(inbox.error).message}
      </Notice>
      <Button onClick={() => void inbox.refetch()}>重试</Button>
    </div>
  ) : (
    <div className="skeleton-block" aria-hidden="true" />
  );
}

/** What stands beside the way an item takes: every open one, the ones set aside and the harmless ones. */
const ASIDE = ITEM_FILTERS.filter(({ state }) => state === null || state === 'shelved' || state === 'harmless');

function ItemList({ reg, shown, inbox, now }: { reg: Reg; shown: ItemsShown; inbox: OpsInbox | undefined; now: Date }) {
  const { state, domain } = shown;
  /** Every group's items by state. */
  const counts: Readonly<Record<string, number>> = inbox?.states ?? {};
  const named = domainsOf(reg).find(({ id }) => id === domain);
  const items = useOpsItems(shown, true);
  const rows = loaded(items);
  const states = ASIDE.filter(
    (filter) => filter.state === null || filter.state === state || (counts[filter.state] ?? 0) > 0,
  );
  return (
    <Panel
      title={state === null ? '没关掉的事项' : `「${ITEM_STATE[state].label}」的事项`}
      note="点一条看它的证据、修复方案和处置记录"
      aside={
        <Filters
          label="按状态筛选"
          items={states.map((filter) => ({
            href: listHash({ state: filter.state, domain }),
            label: filter.label,
            ...(filter.state === null || domain !== null ? {} : { count: counts[filter.state] ?? 0 }),
            current: filter.state === state,
          }))}
        />
      }
    >
      <Filters
        label="按组筛选"
        items={[{ id: null, name: '全部' }, ...domainsOf(reg)].map(({ id, name }) => ({
          href: listHash({ state, domain: id }),
          label: name,
          current: id === domain,
        }))}
      />
      {items.isPending ? <div className="skeleton-block" aria-hidden="true" /> : null}
      {items.isError ? (
        <Notice tone="danger" alert>
          无法读取事项：{toApiError(items.error).message}
        </Notice>
      ) : null}
      {items.data && rows.length === 0 ? (
        <Empty>
          {named === undefined ? '' : `${named.name}：`}
          {state === null ? '没有未关闭的事项。' : `没有「${ITEM_STATE[state].label}」的事项。`}
        </Empty>
      ) : null}
      {rows.length > 0 ? <ItemRecords reg={reg} items={rows} now={now} label="事项" policy={inbox?.policy} /> : null}
      {items.hasNextPage ? (
        <Button onClick={() => void items.fetchNextPage()} disabled={items.isFetchingNextPage}>
          {items.isFetchingNextPage ? '正在加载…' : '加载更多'}
        </Button>
      ) : null}
    </Panel>
  );
}

/** Where the item's source is shown: its app's page, Home's own page, or 用量 for the account's; nothing otherwise. */
function SourceLink({ reg, source }: { reg: Reg; source: string }) {
  const href = sourceHash(reg, source);
  if (href === null) return null;
  return (
    <a className="small" href={href}>
      {source === 'cloudflare' ? '在「用量」查看 →' : `${nameOf(reg, source)} 的应用页 →`}
    </a>
  );
}

function ItemDetail({ reg, id, now }: { reg: Reg; id: string; now: Date }) {
  const query = useOpsItem(id);
  // Kept here, as the decision's own button goes away once the item is read again.
  const [said, tell] = useState<Outcome | null>(null);
  const back = (
    <a className="back" href={routeHash({ view: 'items' })}>
      <ChevronLeft size={16} aria-hidden="true" />
      全部事项
    </a>
  );
  const item = query.data;
  const gone = query.isError && toApiError(query.error).code === 'not_found';
  if (item === undefined || gone)
    return (
      <>
        {back}
        {gone ? (
          <Notice tone="danger" alert>
            找不到事项 {id}。
          </Notice>
        ) : (
          <PageUnread query={query} failed="无法读取事项" />
        )}
      </>
    );
  const state = ITEM_STATE[item.state];
  // One item holds every failed job of an app: the title says which fail now.
  const jobs = failedJobs(item.code, item.evidence.metrics).map((job) => job.name);
  return (
    <article className="view" aria-labelledby="item-title">
      {back}
      <ReadAgain query={query} at={query.dataUpdatedAt} now={now} />
      <header className="stack">
        <h1 id="item-title" className="wrap">
          {id} · {nameOf(reg, item.app)} · {signalName(reg, item.app, item.code)}
          {jobs.length > 0 ? `：${jobs.join('、')}` : null}
        </h1>
        {/* One mark, the item's state; its severity and whether its condition holds are words beside it. */}
        <div className="cluster">
          <Pill tone={state.tone} strong>
            {state.label}
          </Pill>
          <span className="small muted">
            {SEVERITY[item.severity].label} · {item.active ? '条件仍存在' : '条件已恢复'}
          </span>
          <SourceLink reg={reg} source={item.app} />
        </div>
        {item.security ? (
          <p className="small text-warn">
            <ShieldAlert size={14} aria-hidden="true" /> 安全类事项：只能在 Home 上决定；助理也能看到全部详情。
          </p>
        ) : null}
      </header>
      <Columns>
        <Column>
          {item.plan !== null ? (
            <PlanSection reg={reg} item={item} id={id} tell={tell} />
          ) : (
            <Empty>还没有修复方案：Agent 在处理，或还没轮到它。</Empty>
          )}
          <Decisions item={item} id={id} now={now} said={said} tell={tell} />
        </Column>
        <Column>
          <Evidence item={item} reg={reg} now={now} />
          <Runs item={item} reg={reg} now={now} />
          <History item={item} now={now} />
        </Column>
      </Columns>
    </article>
  );
}

/** Text an agent wrote, or the owner's relayed words: plain, wrapped, never formatted. */
function Text({ title, text }: { title: string; text: string }) {
  return (
    <div className="text-block">
      <h3 className="subhead">{title}</h3>
      <p className="plain">{text}</p>
    </div>
  );
}

/** Takes how a decision ended: the page says it under 你的决定. */
type Tell = (outcome: Outcome | null) => void;

function PlanSection({ reg, item, id, tell }: { reg: Reg; item: OpsItem; id: string; tell: Tell }) {
  const plan = item.plan;
  if (plan === null) return null;
  return (
    <Card id="plan" title="修复方案" level={2} actions={<Pill tone="neutral">Agent 撰写</Pill>}>
      <Text title="结论" text={plan.conclusion} />
      <Text title="根因" text={plan.root_cause} />
      <Text title="不处理的后果" text={plan.consequence} />
      {item.owner_note !== null ? <Text title="你的话（经助理转达）" text={item.owner_note.text} /> : null}
      <Rows ordered label="方案选项">
        {plan.options.map((option, index) => (
          <OptionRow
            key={option.plan_id}
            reg={reg}
            item={item}
            id={id}
            option={option}
            recommended={index === 0}
            tell={tell}
          />
        ))}
      </Rows>
    </Card>
  );
}

function OptionRow({
  reg,
  item,
  id,
  option,
  recommended,
  tell,
}: {
  reg: Reg;
  item: OpsItem;
  id: string;
  option: OpsPlanOption;
  recommended: boolean;
  tell: Tell;
}) {
  const approved = item.approved?.plan_id === option.plan_id;
  return (
    <Row
      title={
        <span className="subhead">
          {recommended ? '建议' : '备选'} · {PLAN_TYPE[option.type]}
        </span>
      }
      aside={approved ? <Pill tone="ok">已批准</Pill> : undefined}
    >
      <span className="small">
        {nameOf(reg, option.target)}
        {option.type === 'runtime_op' ? ` · ${optionLabel(option)}` : ''}
      </span>
      <p className="plain">{option.summary}</p>
      {option.scope.length > 0 ? (
        <div>
          <p className="small muted">会改动的文件（改动范围之外的提交会被拒绝）：</p>
          <ul className="small">
            {option.scope.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {option.approvable ? (
        <div className="cluster row-actions">
          <ConfirmAction
            label={recommended ? '批准建议' : '批准这个备选'}
            title={`批准 ${id} 的${recommended ? '建议' : '备选'}方案`}
            variant={recommended ? 'primary' : 'secondary'}
            purpose={{
              kind: option.home_only ? 'home_op' : 'approve',
              item: id,
              plan_id: option.plan_id,
              fingerprint: option.fingerprint,
            }}
            run={(proof) =>
              attempt(() =>
                api.decideOpsItem(id, {
                  etag: item.etag,
                  kind: 'approve',
                  plan_id: option.plan_id,
                  fingerprint: option.fingerprint,
                  ...(proof === null ? {} : { proof }),
                }),
              )
            }
            done="已批准。"
            tell={tell}
          >
            <p>
              {nameOf(reg, option.target)}：
              {option.type === 'runtime_op'
                ? `运行「${optionLabel(option)}」，Agent 下一轮验证`
                : `${PLAN_TYPE[option.type]}，由修复运行按方案实现并按 CI 合入`}
              。
            </p>
            {option.home_only ? <p className="small">这是只能在 Home 上批准的操作。</p> : null}
          </ConfirmAction>
        </div>
      ) : null}
    </Row>
  );
}

const REASON_OPTIONS = CLOSE_REASONS.map((entry) => ({ value: entry.reason, label: entry.label }));

/** The local midnight of the day chosen, never past Home's bound. */
function shelvedTo(day: string, { shelve_until_max: max }: OpsItem): string {
  const midnight = new Date(`${day}T00:00:00`).getTime();
  return new Date(max === null ? midnight : Math.min(midnight, Date.parse(max))).toISOString();
}

/**
 * The decisions open to the owner now, each in its own dialog. Closing or shelving an item of the security class, or a
 * critical one whose condition is present, takes the owner's passkey for exactly that decision (worker
 * guardrails/gate-owner.ts decideNeedsProof). How the last one ended stays under them, also when none is left.
 */
function Decisions({
  item,
  id,
  now,
  said,
  tell,
}: {
  item: OpsItem;
  id: string;
  now: Date;
  said: Outcome | null;
  tell: Tell;
}) {
  const [until, setUntil] = useState('');
  const [reason, setReason] = useState<'not_needed' | 'fixed_elsewhere'>('not_needed');
  const decide = (decision: Parameters<typeof api.decideOpsItem>[1], proof: string | null = null) =>
    attempt(() => api.decideOpsItem(id, proof === null ? decision : { ...decision, proof }));
  const proved = item.security || (item.severity === 'critical' && item.active);
  const purpose = (decision: 'close' | 'shelve') =>
    proved ? { purpose: { kind: 'decide' as const, item: id, decision } } : {};
  const open = item.decisions.filter((kind) => kind !== 'approve');
  if (open.length === 0 && item.incidents.length === 0 && said === null) return null;
  // Local days, as the day chosen becomes its local midnight below: the first is tomorrow's, the last the bound's.
  const max = item.shelve_until_max === null ? null : dayOf(new Date(item.shelve_until_max));
  const tomorrow = shiftDay(dayOf(now), 1);
  return (
    <Card id="decisions" title="你的决定" level={2}>
      <div className="btn-grid">
        {item.incidents.map((incident) => (
          <ConfirmAction
            key={incident}
            label="清除事件"
            title={`清除事件：${INCIDENTS[incident].title}`}
            variant="primary"
            purpose={{ kind: 'clear_incident', incident }}
            run={(proof) => attempt(() => api.clearOpsIncident(`opsIncidents/${incident}`, proof ?? ''))}
            done="已清除；事项在下一次巡检恢复。"
            tell={tell}
          >
            <p>{INCIDENTS[incident].effect}</p>
          </ConfirmAction>
        ))}
        {open.includes('owner_done') ? (
          <ConfirmAction
            label="我已处理"
            title={`${id}：我已处理`}
            run={() => decide({ etag: item.etag, kind: 'owner_done' })}
            done="已记下，Agent 下一轮验证。"
            tell={tell}
          >
            <p>事项转为「已修复，待验证」，Agent 下一轮验证。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('reject') ? (
          <ConfirmAction
            label="退回重新诊断"
            title={`${id}：退回重新诊断`}
            run={() => decide({ etag: item.etag, kind: 'reject' })}
            done="已退回，Agent 下一轮换方案。"
            tell={tell}
          >
            <p>方案作废，事项回到「处理中」，Agent 下一轮重新诊断。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('shelve') && max !== null ? (
          <ConfirmAction
            label="搁置"
            title={`${id}：搁置到某天`}
            {...purpose('shelve')}
            missing={until === '' ? '先选一个日期。' : null}
            run={(proof) => decide({ etag: item.etag, kind: 'shelve', until: shelvedTo(until, item) }, proof)}
            done="已搁置，到期回到「需要你处理」。"
            tell={tell}
            fields={<DateField label="搁置到" showLabel value={until} min={tomorrow} max={max} onChange={setUntil} />}
          >
            <p>最晚 {max}。到期后回到「需要你处理」。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('close') ? (
          <ConfirmAction
            label="关闭"
            title={`${id}：关闭`}
            {...purpose('close')}
            run={(proof) => decide({ etag: item.etag, kind: 'close', reason }, proof)}
            done="已关闭；条件再变化时会重新打开。"
            tell={tell}
            fields={
              <div className="pc-form-row">
                <span className="pc-label">原因</span>
                <Segmented label="原因" options={REASON_OPTIONS} value={reason} onChange={setReason} />
              </div>
            }
          >
            <p>事项关闭；条件再变化时会重新打开。</p>
          </ConfirmAction>
        ) : null}
      </div>
      <ActionMessage message={said} />
    </Card>
  );
}

/** The evidence times with a Chinese name (items/project.ts: a condition's `since`, `joined` and `recovered`). */
const TIME_LABELS: Readonly<Record<string, string>> = {
  since: '开始于',
  joined: '新任务失败于',
  recovered: '恢复于',
};

function Evidence({ item, reg, now }: { item: OpsItem; reg: Reg; now: Date }) {
  const { codes, metrics, times, ids } = item.evidence;
  // canary_skipped's reason is its metric's key (contracts/ops-v1 README "Daily canary": {"no_endpoint": 1}).
  const skipped = item.code === 'canary_skipped' ? Object.keys(metrics) : [];
  // A reason the same as the signal itself says nothing more.
  const reasons = [
    ...codes.filter((code) => code !== item.code).map((code) => signalName(reg, item.app, code)),
    ...skipped.map(canaryCodeLabel),
  ];
  // A metric, time or id without a Chinese name is never a row of its own: its key and value go under 原始计数.
  const jobs = failedJobs(item.code, metrics);
  const spoken = namedMetrics(item.code, metrics, (app) => nameOf(reg, app));
  const named = new Set([...skipped, ...[...jobs, ...spoken].map((row) => row.metric)]);
  const metricRows = Object.entries(metrics).filter(([name]) => !named.has(name));
  const raw = metricRows.filter(([name]) => !isKnownCounter(name));
  const rawTimes = Object.entries(times).filter(([name]) => !Object.hasOwn(TIME_LABELS, name));
  const rawIds = Object.entries(ids).filter(([name]) => !isKnownCounter(name));
  return (
    <Card id="evidence" title="证据" level={2}>
      <Facts>
        <Fact label="信号">{signalName(reg, item.app, item.code)}</Fact>
        {item.object !== '' ? (
          <Fact label="对象">
            <code>{item.object}</code>
          </Fact>
        ) : null}
        <Fact label="首次发现">
          <Time iso={item.first_seen} now={now} />
        </Fact>
        <Fact label="最近一次">
          <Time iso={item.last_seen} now={now} />
        </Fact>
        {reasons.length > 0 ? <Fact label="观察到的原因">{reasons.join('、')}</Fact> : null}
        {jobs.map((job) => (
          <Fact key={`j-${job.metric}`} label="失败的任务">
            <code>{job.name}</code>
            {job.why === null ? null : `：${job.why}`}
          </Fact>
        ))}
        {spoken.map((row) => (
          <Fact key={`n-${row.metric}`} label={row.label}>
            {row.value}
          </Fact>
        ))}
        {metricRows
          .filter(([name]) => isKnownCounter(name))
          .map(([name, value]) => (
            <Fact key={`m-${name}`} label={counterInfo(name).label}>
              {counterValue(name, value)}
            </Fact>
          ))}
        {Object.entries(times)
          .filter(([name]) => Object.hasOwn(TIME_LABELS, name))
          .map(([name, value]) => (
            <Fact key={`t-${name}`} label={TIME_LABELS[name]}>
              <Time iso={value} now={now} relative={false} />
            </Fact>
          ))}
        {Object.entries(ids)
          .filter(([name]) => isKnownCounter(name))
          .map(([name, value]) => (
            <Fact key={`i-${name}`} label={counterInfo(name).label}>
              <code>{value}</code>
            </Fact>
          ))}
        {item.attempts > 0 ? <Fact label="自动尝试">{formatNumber(item.attempts)} 次</Fact> : null}
        {item.shelved_until !== null ? (
          <Fact label="搁置到">
            <Time iso={item.shelved_until} now={now} />
          </Fact>
        ) : null}
        {item.harmless_until !== null ? (
          <Fact label="无害判定有效到">
            <Time iso={item.harmless_until} now={now} />
          </Fact>
        ) : null}
      </Facts>
      <RawCounts entries={raw} />
      {rawTimes.length + rawIds.length > 0 ? (
        <More summary={`其他原始记录（${String(rawTimes.length + rawIds.length)} 项）`}>
          <Facts>
            {rawTimes.map(([name, value]) => (
              <Fact key={`rt-${name}`} label={<code>{name}</code>}>
                <Time iso={value} now={now} relative={false} />
              </Fact>
            ))}
            {rawIds.map(([name, value]) => (
              <Fact key={`ri-${name}`} label={<code>{name}</code>}>
                <code>{value}</code>
              </Fact>
            ))}
          </Facts>
        </More>
      ) : null}
    </Card>
  );
}

function Runs({ reg, item, now }: { reg: Reg; item: OpsItem; now: Date }) {
  if (item.runs.length === 0) return null;
  return (
    <Card id="runs" title="运行" level={2}>
      <Rows>
        {item.runs.map((run) => (
          <Row key={run.run_id} title={`${nameOf(reg, run.app)} · ${run.op_title ?? run.op}`}>
            <span className="small muted">
              {RUN_STATE[run.state] ?? run.state}
              {run.code !== null ? <span title={run.code}>（{runCodeLabel(run.code)}）</span> : ''} ·{' '}
              <span className="nowrap">{formatTime(run.at, now)}</span> · {VERIFY[run.verify]?.label ?? run.verify}
            </span>
          </Row>
        ))}
      </Rows>
    </Card>
  );
}

function History({ item, now }: { item: OpsItem; now: Date }) {
  return (
    <Card id="history" title="记录" level={2}>
      {item.history.length === 0 ? (
        <Empty>还没有记录。</Empty>
      ) : (
        <Rows timeline label="记录">
          {item.history.map((row, index) => (
            <Row
              key={`${row.at}-${String(index)}`}
              at={
                <time dateTime={row.at} title={formatTime(row.at, now)}>
                  {timelineAt(row.at, now)}
                </time>
              }
            >
              <span>
                {VIA[row.via]} · {activityLabel(row)}
                {row.result !== 'ok' ? <span className="muted"> · 被拒绝：{refusalText(row.result)}</span> : null}
              </span>
            </Row>
          ))}
        </Rows>
      )}
    </Card>
  );
}
