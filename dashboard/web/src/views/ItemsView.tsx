import { ChevronLeft, ChevronRight, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import type { OpsInbox, OpsItem, OpsItemSummary, OpsPlanOption } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire'
import { api, toApiError, type ItemState } from '../api/client'
import { useOpsItem, useOpsItems } from '../api/queries'
import { attempt, ConfirmAction } from '../components/OpsActions'
import { PasskeysPanel } from '../components/PasskeysPanel'
import { Button, Fact, Facts, Notice, Pill, Time } from '../components/ui'
import { formatNumber, formatTime } from '../lib/format'
import { counterInfo, reasonLabel, SEVERITY, signalLabel } from '../lib/labels'
import {
  activityLabel, CLOSE_REASONS, INCIDENTS, ITEM_FILTERS, ITEM_STATE, itemIdOf, optionLabel, PLAN_TYPE, refusalText, RUN_STATE, VERIFY, VIA,
} from '../lib/ops-labels'
import { nameOf, type Reg } from '../lib/registry'
import { routeHash } from '../router'

/**
 * 事项 `#/items` (docs/design.md "Home's pages"; DESIGN 4.3, 4.10): the inbox's items as cards, narrowed by state; one
 * item in full at `#/items/M-17` with the owner's decisions; the owner's passkeys below the list. Everything an agent
 * wrote is plain text marked as the agent's; every refusal is its closed code as a sentence.
 */
export function ItemsView({ registry, item, state, inbox, now }: {
  registry: Reg
  item: string | undefined
  state: string | undefined
  /** The inbox (the app shell reads it): its counts by state label the filters. */
  inbox: OpsInbox | undefined
  now: Date
}) {
  return (
    <div className="view view-items">
      {item === undefined ? <ItemList reg={registry} state={(state ?? null) as ItemState | null} counts={inbox?.states ?? {}} now={now} />
        : <ItemDetail reg={registry} id={item} now={now} />}
      {item === undefined ? <PasskeysPanel now={now} /> : null}
    </div>
  )
}

function ItemList({ reg, state, counts, now }: { reg: Reg; state: ItemState | null; counts: Readonly<Record<string, number>>; now: Date }) {
  const items = useOpsItems(state, true)
  const rows = items.data?.pages.flatMap((page) => page.ops_items) ?? []
  return (
    <section className="ops-items" aria-labelledby="items-title">
      <div className="view-head">
        <h1 id="items-title">事项</h1>
        <p className="small muted">每条告警是一条有状态、有证据、有处置记录的事项。agent 处理能处理的；需要你的，带修复方案转到这里和首页。</p>
      </div>
      <nav className="ops-filters" aria-label="按状态筛选">
        {ITEM_FILTERS.map((filter) => {
          const count = filter.state === null ? null : counts[filter.state]
          return (
            <a
              key={filter.label}
              className="ops-filter"
              href={routeHash(filter.state === null ? { view: 'items' } : { view: 'items', state: filter.state })}
              aria-current={filter.state === state ? 'page' : undefined}
            >
              {filter.label}
              {count !== undefined && count !== null && count > 0 ? <span className="ops-filter-count">{formatNumber(count)}</span> : null}
            </a>
          )
        })}
      </nav>
      {items.isPending ? <div className="skeleton-block" aria-hidden="true" /> : null}
      {items.isError ? <Notice tone="danger" alert>无法读取事项：{toApiError(items.error).message}</Notice> : null}
      {items.data && rows.length === 0 ? <p className="empty">{state === null ? '没有未关闭的事项。' : `没有「${ITEM_STATE[state].label}」的事项。`}</p> : null}
      <div className="ops-cards ops-cards-grid">
        {rows.map((row) => <ItemCard key={row.name} reg={reg} item={row} now={now} />)}
      </div>
      {items.hasNextPage ? (
        <Button onClick={() => void items.fetchNextPage()} disabled={items.isFetchingNextPage}>
          {items.isFetchingNextPage ? '正在加载…' : '加载更多'}
        </Button>
      ) : null}
    </section>
  )
}

function ItemCard({ reg, item, now }: { reg: Reg; item: OpsItemSummary; now: Date }) {
  const id = itemIdOf(item.name)
  const state = ITEM_STATE[item.state]
  return (
    <a className={`ops-card ops-card-link-card ops-card-${item.severity}`} href={routeHash({ view: 'items', item: id })} aria-label={`${id}：${nameOf(reg, item.app)}，${state.label}`}>
      <span className="ops-card-head">
        <span className="ops-card-title">
          {id} · {nameOf(reg, item.app)}
        </span>
        <Pill tone={state.tone}>{state.label}</Pill>
      </span>
      <span className="ops-card-reason">{item.conclusion ?? signalLabel(item.code)}</span>
      <span className="small muted">
        {SEVERITY[item.severity].label}{item.conclusion !== null ? ` · ${signalLabel(item.code)}` : ''} · {formatTime(item.state_at, now)}
        {item.shelved_until !== null ? ` · 搁置到 ${formatTime(item.shelved_until, now)}` : ''}
        {item.security ? ' · 安全类' : ''}
      </span>
      <ChevronRight className="chevron" size={16} aria-hidden="true" />
    </a>
  )
}

function ItemDetail({ reg, id, now }: { reg: Reg; id: string; now: Date }) {
  const query = useOpsItem(id)
  const back = (
    <a className="ops-back" href={routeHash({ view: 'items' })}>
      <ChevronLeft size={16} aria-hidden="true" />
      全部事项
    </a>
  )
  if (query.isPending) return <>{back}<div className="skeleton-block" aria-hidden="true" /></>
  if (query.isError) {
    const failure = toApiError(query.error)
    return (
      <>
        {back}
        <Notice tone="danger" alert>
          {failure.code === 'not_found' ? `找不到事项 ${id}。` : `无法读取事项：${failure.message}`}
        </Notice>
      </>
    )
  }
  const item = query.data
  const state = ITEM_STATE[item.state]
  return (
    <article className="ops-item" aria-labelledby="item-title">
      {back}
      <header className="ops-item-head">
        <h1 id="item-title">
          {id} · {nameOf(reg, item.app)} · {signalLabel(item.code)}
        </h1>
        <div className="row-wrap">
          <Pill tone={state.tone} strong>{state.label}</Pill>
          <Pill tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Pill>
          {item.active ? <Pill tone="warn">条件仍存在</Pill> : <Pill tone="ok">条件已消失</Pill>}
        </div>
        {item.security ? (
          <p className="small ops-card-note">
            <ShieldAlert size={14} aria-hidden="true" /> 安全类事项：只能在 Home 上决定；Duet 只看到条数和「详情只在 Home」。
          </p>
        ) : null}
      </header>
      <div className="ops-item-body">
        <div className="ops-item-main">
          {item.plan !== null ? <PlanSection reg={reg} item={item} id={id} /> : <p className="empty">还没有修复方案：agent 在处理，或还没轮到它。</p>}
          <Decisions item={item} id={id} now={now} />
        </div>
        <div className="ops-item-side">
          <Evidence item={item} now={now} />
          <Runs item={item} reg={reg} now={now} />
          <History item={item} now={now} />
        </div>
      </div>
    </article>
  )
}

/** Text an agent wrote: plain text, bounded by Home, marked as the agent's. */
function AgentText({ title, text }: { title: string; text: string }) {
  return (
    <div className="ops-text">
      <h3 className="ops-text-title">
        {title} <span className="ops-agent-mark">agent 撰写</span>
      </h3>
      <p className="ops-agent-text">{text}</p>
    </div>
  )
}

function PlanSection({ reg, item, id }: { reg: Reg; item: OpsItem; id: string }) {
  const plan = item.plan
  if (plan === null) return null
  return (
    <section className="card ops-plan" aria-labelledby="plan-title">
      <h2 id="plan-title">修复方案</h2>
      <AgentText title="结论" text={plan.conclusion} />
      <AgentText title="根因" text={plan.root_cause} />
      <AgentText title="不处理的后果" text={plan.consequence} />
      {item.owner_note !== null ? (
        <div className="ops-text">
          <h3 className="ops-text-title">
            你的话 <span className="ops-agent-mark">经 Duet 转达</span>
          </h3>
          <p className="ops-agent-text">{item.owner_note.text}</p>
        </div>
      ) : null}
      <ol className="ops-options">
        {plan.options.map((option, index) => (
          <OptionCard key={option.plan_id} reg={reg} item={item} id={id} option={option} recommended={index === 0} />
        ))}
      </ol>
    </section>
  )
}

function OptionCard({ reg, item, id, option, recommended }: { reg: Reg; item: OpsItem; id: string; option: OpsPlanOption; recommended: boolean }) {
  const approved = item.approved?.plan_id === option.plan_id
  return (
    <li className="ops-option">
      <div className="ops-card-head">
        <span className="ops-card-title">
          {recommended ? '建议' : '备选'} · {PLAN_TYPE[option.type]}
        </span>
        {approved ? <Pill tone="ok">已批准</Pill> : null}
      </div>
      <p className="small">
        {nameOf(reg, option.target)}
        {option.type === 'runtime_op' ? ` · ${optionLabel(option)}` : ''}
      </p>
      <p className="ops-agent-text">{option.summary}</p>
      {option.scope.length > 0 ? (
        <div>
          <p className="small muted">会改动的文件（改动范围之外的提交会被拒绝）：</p>
          <ul className="ops-scope">
            {option.scope.map((path) => (
              <li key={path}>
                <code>{path}</code>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {option.approvable ? (
        <ConfirmAction
          label={recommended ? '批准建议' : '批准这个备选'}
          title={`批准 ${id} 的${recommended ? '建议' : '备选'}方案`}
          variant={recommended ? 'primary' : 'secondary'}
          purpose={{ kind: option.home_only ? 'home_op' : 'approve', item: id, plan_id: option.plan_id, fingerprint: option.fingerprint }}
          run={(proof) => attempt(() => api.decideOpsItem(id, { etag: item.etag, kind: 'approve', plan_id: option.plan_id, fingerprint: option.fingerprint,
            ...(proof === null ? {} : { proof }) }))}
          done="已批准。"
        >
          <p>
            {nameOf(reg, option.target)}：{option.type === 'runtime_op' ? `运行「${optionLabel(option)}」，agent 下一轮验证` : `${PLAN_TYPE[option.type]}，由修复运行按方案实现并按 CI 合入`}。
          </p>
          {option.home_only ? <p className="small">这是只能在 Home 上批准的操作。</p> : null}
        </ConfirmAction>
      ) : null}
    </li>
  )
}

/** The browser-local calendar day (YYYY-MM-DD) of `date`: what <input type="date"> and `${day}T00:00:00` mean. */
function localDay(date: Date): string {
  return `${String(date.getFullYear())}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/** The decisions open to the owner now, each in its own dialog. */
function Decisions({ item, id, now }: { item: OpsItem; id: string; now: Date }) {
  const [until, setUntil] = useState('')
  const [reason, setReason] = useState<'not_needed' | 'fixed_elsewhere'>('not_needed')
  const decide = (decision: Parameters<typeof api.decideOpsItem>[1]) => attempt(() => api.decideOpsItem(id, decision))
  const open = item.decisions.filter((kind) => kind !== 'approve')
  if (open.length === 0 && item.incidents.length === 0) return null
  // Local days, as the day chosen becomes its local midnight below: the first is tomorrow's, the last the bound's.
  const max = item.shelve_until_max === null ? null : localDay(new Date(item.shelve_until_max))
  const tomorrow = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))
  return (
    <section className="card ops-decisions" aria-labelledby="decisions-title">
      <h2 id="decisions-title">你的决定</h2>
      <div className="row-wrap">
        {item.incidents.map((incident) => (
          <ConfirmAction
            key={incident}
            label="清除事件"
            title={`清除事件：${INCIDENTS[incident].title}`}
            variant="primary"
            purpose={{ kind: 'clear_incident', incident }}
            run={(proof) => attempt(() => api.clearOpsIncident(`opsIncidents/${incident}`, proof ?? ''))}
            done="已清除；事项在下一次巡检恢复。"
          >
            <p>{INCIDENTS[incident].effect}</p>
          </ConfirmAction>
        ))}
        {open.includes('owner_done') ? (
          <ConfirmAction label="我已处理" title={`${id}：我已处理`} run={() => decide({ etag: item.etag, kind: 'owner_done' })} done="已记下，agent 下一轮验证。">
            <p>事项转为「已修复，待验证」，agent 下一轮验证。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('reject') ? (
          <ConfirmAction label="退回重新诊断" title={`${id}：退回重新诊断`} run={() => decide({ etag: item.etag, kind: 'reject' })} done="已退回，agent 下一轮换方案。">
            <p>方案作废，事项回到「处理中」，agent 下一轮重新诊断。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('shelve') && max !== null ? (
          <ConfirmAction
            label="搁置"
            title={`${id}：搁置到某天`}
            run={() => (until === '' || item.shelve_until_max === null ? Promise.resolve('先选一个日期。') : decide({
              etag: item.etag, kind: 'shelve',
              // The local midnight of the day chosen, never past Home's bound.
              until: new Date(Math.min(new Date(`${until}T00:00:00`).getTime(), Date.parse(item.shelve_until_max))).toISOString(),
            }))}
            done="已搁置，到期回到「需要你处理」。"
            fields={
              <label className="ops-field">
                搁置到
                <input type="date" value={until} min={tomorrow} max={max} onChange={(event) => setUntil(event.target.value)} />
              </label>
            }
          >
            <p>最晚 {max}。到期后回到「需要你处理」。</p>
          </ConfirmAction>
        ) : null}
        {open.includes('close') ? (
          <ConfirmAction
            label="关闭"
            title={`${id}：关闭`}
            run={() => decide({ etag: item.etag, kind: 'close', reason })}
            done="已关闭；条件再变化时会重新打开。"
            fields={
              <fieldset className="ops-field">
                <legend>原因</legend>
                {CLOSE_REASONS.map((entry) => (
                  <label key={entry.reason}>
                    <input type="radio" name="close-reason" checked={reason === entry.reason} onChange={() => setReason(entry.reason)} /> {entry.label}
                  </label>
                ))}
              </fieldset>
            }
          >
            <p>事项关闭；条件再变化时会重新打开。</p>
          </ConfirmAction>
        ) : null}
      </div>
    </section>
  )
}

function Evidence({ item, now }: { item: OpsItem; now: Date }) {
  const { codes, metrics, times, ids } = item.evidence
  return (
    <section className="card" aria-labelledby="evidence-title">
      <h2 id="evidence-title">信号</h2>
      <Facts>
        <Fact label="信号">{signalLabel(item.code)}</Fact>
        {item.object !== '' ? <Fact label="对象"><code>{item.object}</code></Fact> : null}
        <Fact label="首次发现"><Time iso={item.first_seen} now={now} /></Fact>
        <Fact label="最近一次"><Time iso={item.last_seen} now={now} /></Fact>
        {codes.length > 0 ? <Fact label="观察到的原因">{codes.map(reasonLabel).join('、')}</Fact> : null}
        {Object.entries(metrics).map(([name, value]) => (
          <Fact key={`m-${name}`} label={counterInfo(name).label}>{formatNumber(value)}</Fact>
        ))}
        {Object.entries(times).map(([name, value]) => (
          <Fact key={`t-${name}`} label={name}><Time iso={value} now={now} relative={false} /></Fact>
        ))}
        {Object.entries(ids).map(([name, value]) => (
          <Fact key={`i-${name}`} label={name}><code>{value}</code></Fact>
        ))}
        {item.attempts > 0 ? <Fact label="自动尝试">{formatNumber(item.attempts)} 次</Fact> : null}
        {item.shelved_until !== null ? <Fact label="搁置到"><Time iso={item.shelved_until} now={now} /></Fact> : null}
        {item.harmless_until !== null ? <Fact label="无害判定有效到"><Time iso={item.harmless_until} now={now} /></Fact> : null}
      </Facts>
    </section>
  )
}

function Runs({ reg, item, now }: { reg: Reg; item: OpsItem; now: Date }) {
  if (item.runs.length === 0) return null
  return (
    <section className="card" aria-labelledby="runs-title">
      <h2 id="runs-title">运行</h2>
      <ul className="ops-rows">
        {item.runs.map((run) => (
          <li key={run.run_id}>
            <span>{nameOf(reg, run.app)} · {run.op_title ?? run.op}</span>
            <span className="small muted">
              {RUN_STATE[run.state] ?? run.state}
              {run.code !== null ? `（${run.code}）` : ''} · {formatTime(run.at, now)} · {VERIFY[run.verify]?.label ?? run.verify}
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

function History({ item, now }: { item: OpsItem; now: Date }) {
  return (
    <section className="card" aria-labelledby="history-title">
      <h2 id="history-title">记录</h2>
      {item.history.length === 0 ? (
        <p className="small muted">还没有记录。</p>
      ) : (
        <ol className="ops-rows">
          {item.history.map((row, index) => (
            <li key={`${row.at}-${String(index)}`}>
              <span>
                {VIA[row.via]} · {activityLabel(row)}
              </span>
              <span className="small muted">
                {formatTime(row.at, now)}
                {row.result !== 'ok' ? ` · 被拒绝：${refusalText(row.result)}` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}
