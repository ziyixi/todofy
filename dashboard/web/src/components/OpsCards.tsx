import { ChevronRight, ShieldAlert } from 'lucide-react'
import { useState } from 'react'
import type { OpsActivity, OpsChange, OpsIncident, OpsInbox, OpsItemSummary, OpsSwitch } from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire'
import { api } from '../api/client'
import { failureText } from '../api/passkey-proof'
import { useOpsWrite } from '../api/queries'
import { formatClock, formatRelative, formatTime } from '../lib/format'
import { SEVERITY, signalLabel } from '../lib/labels'
import {
  activityLabel, INCIDENTS, itemIdOf, optionLabel, PLAN_TYPE, SWITCH_REASON, SWITCHES, switchValueLabel, VIA, VERIFY,
  type IncidentName, type SwitchName,
} from '../lib/ops-labels'
import { nameOf, type Reg } from '../lib/registry'
import { routeHash } from '../router'
import { ActionMessage, attempt, ConfirmAction } from './OpsActions'
import { Button, Pill } from './ui'

const itemHash = (name: string): string => routeHash({ view: 'items', item: itemIdOf(name) })

/** The agent's health in one line: Duet's last read, the last round, the agent mode; the policy when it is not active. */
export function OpsStatusLine({ inbox, now }: { inbox: OpsInbox; now: Date }) {
  const { health } = inbox
  const agent = inbox.switches.find((entry) => entry.name === 'opsSwitches/agent_mode')
  return (
    <div className="ops-status small" aria-label="运维状态">
      <span>Duet 上次读取：{health.brief_read_at === null ? '还没有' : formatRelative(health.brief_read_at, now)}</span>
      <span>
        上一轮运维：
        {health.round_running ? '进行中' : health.last_round_result === null ? '还没有' : `${health.last_round_result === 'ok' ? '正常结束' : '未正常结束'}（${formatTime(health.last_round_at ?? '', now)}）`}
      </span>
      {agent !== undefined ? <span>agent：{switchValueLabel('agent_mode', agent.value)}</span> : null}
      {health.agent_missing ? <span className="text-warn">agent 已连续错过运维轮</span> : null}
      {inbox.policy !== 'active' ? <span className="text-warn">{inbox.policy === 'draft' ? '运维策略为草稿：agent 最多只读' : '运维策略未加载：agent 已停'}</span> : null}
    </div>
  )
}

/**
 * 「agent 当前生效的改动」: only while there are any, each with its end or 「直到你恢复」, and an undo when Home can. A
 * switch lowered by Duet or by Home's own triggers is one too, held until the owner raises it in 开关 (with a passkey):
 * Duet's brief lists it the same way (guardrails/gate.ts briefFacts). A window of expected usage has no undo here: it
 * ends on 用量 (EndUsageWindow), which the line links to.
 */
export function ChangesLine({ reg, changes, switches, now }: { reg: Reg; changes: readonly OpsChange[]; switches: readonly OpsSwitch[]; now: Date }) {
  const undo = useOpsWrite((name: string) => api.undoOpsChange(name))
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const held = switches.filter((entry) => entry.stored !== null && entry.changed_via !== null && entry.changed_via !== 'home')
  if (changes.length === 0 && held.length === 0) return null
  return (
    <section className="ops-changes" aria-labelledby="ops-changes-title">
      <h2 id="ops-changes-title" className="ops-changes-title">agent 当前生效的改动</h2>
      <ul className="ops-changes-list">
        {changes.map((change) => (
          <li key={change.name} className="ops-change">
            <span>
              {nameOf(reg, change.app)} · {change.op_title ?? change.op} · {change.until === null ? '直到你恢复' : `到 ${formatTime(change.until, now)}`}
              {!change.undoable && change.app === 'dashboard' && change.op === 'usage_window' ? (
                <>
                  {' · '}
                  <a href={routeHash({ view: 'cloudflare' })}>在「用量」里结束</a>
                </>
              ) : null}
            </span>
            {change.undoable ? (
              <Button
                variant="ghost"
                disabled={undo.isPending}
                onClick={() => {
                  setMessage(null)
                  undo.mutate(change.name ?? '', {
                    onSuccess: () => setMessage({ ok: true, text: '已撤销，下一次 Alarm 执行。' }),
                    onError: (error) => setMessage({ ok: false, text: errorText(error) }),
                  })
                }}
              >
                撤销
              </Button>
            ) : null}
          </li>
        ))}
        {held.map((entry) => {
          const name = (entry.name ?? '').replace(/^opsSwitches\//, '') as SwitchName
          return (
            <li key={entry.name} className="ops-change">
              <span>
                {SWITCHES[name].title}：{switchValueLabel(name, entry.stored ?? '')} · {entry.changed_via !== null ? VIA[entry.changed_via] : ''} · 直到你恢复（在「开关」里调高）
              </span>
            </li>
          )
        })}
      </ul>
      <ActionMessage message={message} />
    </section>
  )
}

const errorText = failureText

/** One item that needs the owner: one line of reason, the plan's recommendation, one primary action. */
export function NeedsOwnerCard({ reg, item, now }: { reg: Reg; item: OpsItemSummary; now: Date }) {
  const id = itemIdOf(item.name)
  const option = item.recommendation
  const decide = (kind: 'approve' | 'owner_done', proof: string | null) => attempt(() => api.decideOpsItem(id, kind === 'approve'
    ? { etag: item.etag, kind, plan_id: option?.plan_id, fingerprint: option?.fingerprint, ...(proof === null ? {} : { proof }) }
    : { etag: item.etag, kind }))
  return (
    <article className={`ops-card ops-card-${item.severity}`} aria-labelledby={`card-${id}`}>
      <header className="ops-card-head">
        <h3 id={`card-${id}`} className="ops-card-title">
          <a href={itemHash(item.name)}>{id}</a> · {nameOf(reg, item.app)}
        </h3>
        <Pill tone={SEVERITY[item.severity].tone}>{SEVERITY[item.severity].label}</Pill>
      </header>
      <p className="ops-card-reason">{item.conclusion ?? signalLabel(item.code)}</p>
      {option !== null ? (
        <p className="small muted ops-card-plan">
          建议（{PLAN_TYPE[option.type]}）：{option.type === 'runtime_op' ? `${optionLabel(option)} · ` : ''}
          <span className="ops-agent-text">{option.summary}</span>
        </p>
      ) : null}
      {item.security ? (
        <p className="small ops-card-note">
          <ShieldAlert size={14} aria-hidden="true" /> 安全类事项：只能在 Home 上决定，Duet 只看到条数。
        </p>
      ) : null}
      <footer className="ops-card-foot">
        {option?.approvable === true ? (
          <ConfirmAction
            label="批准建议"
            title={`批准 ${id} 的建议`}
            variant="primary"
            purpose={{ kind: option.home_only ? 'home_op' : 'approve', item: id, plan_id: option.plan_id, fingerprint: option.fingerprint }}
            run={(proof) => decide('approve', proof)}
            done="已批准。"
          >
            <p>
              {nameOf(reg, item.app)}：{option.type === 'runtime_op' ? `运行「${optionLabel(option)}」` : PLAN_TYPE[option.type]}
              {option.type === 'code_change' ? `，改动 ${String(option.scope.length)} 个文件，由修复运行实现并按 CI 合入` : ''}。
            </p>
            {option.home_only ? <p className="small">这是只能在 Home 上批准的操作。</p> : null}
          </ConfirmAction>
        ) : option?.type === 'owner_only' ? (
          <ConfirmAction label="我已处理" title={`${id}：我已处理`} variant="primary" run={() => decide('owner_done', null)} done="已记下，agent 下一轮验证。">
            <p>按方案做完了吗？确认后事项转为「已修复，待验证」，agent 下一轮验证。</p>
          </ConfirmAction>
        ) : null}
        <a className="ops-card-link" href={itemHash(item.name)}>
          {option?.approvable === true || option?.type === 'owner_only' ? '详情' : '查看并处理'}
          <ChevronRight size={14} aria-hidden="true" />
        </a>
        <span className="small muted ops-card-age">{formatRelative(item.state_at, now)}转给你</span>
      </footer>
    </article>
  )
}

/** One of the guardrails' incidents: what happened, what it holds down, and its clearing with a passkey. */
export function IncidentCard({ incident, now }: { incident: OpsIncident; now: Date }) {
  const name = (incident.name ?? '').replace(/^opsIncidents\//, '') as IncidentName
  const info = INCIDENTS[name]
  return (
    <article className="ops-card ops-card-critical" aria-labelledby={`incident-${name}`}>
      <header className="ops-card-head">
        <h3 id={`incident-${name}`} className="ops-card-title">
          {incident.item !== null ? <a href={itemHash(incident.item)}>{itemIdOf(incident.item)}</a> : null}
          {incident.item !== null ? ' · ' : null}
          {info.title}
        </h3>
        <Pill tone="danger">严重</Pill>
      </header>
      <p className="ops-card-reason">
        {String(incident.count)} 次，最近 {formatTime(incident.last_at, now)}。{info.effect}
      </p>
      <footer className="ops-card-foot">
        <ConfirmAction
          label="清除"
          title={`清除事件：${info.title}`}
          variant="primary"
          purpose={{ kind: 'clear_incident', incident: name }}
          run={(proof) => attempt(() => api.clearOpsIncident(`opsIncidents/${name}`, proof ?? ''))}
          done="已清除；事项在下一次巡检恢复。"
        >
          <p>确认已经看过原因。清除后，被它降低的开关可以再调高（调高仍要通行密钥）。</p>
        </ConfirmAction>
      </footer>
    </article>
  )
}

/** 「需要你处理」: the incidents first, then the items, one card each. */
export function NeedsOwner({ reg, inbox, now }: { reg: Reg; inbox: OpsInbox; now: Date }) {
  const empty = inbox.incidents.length === 0 && inbox.needs_owner.length === 0
  return (
    <section className="ops-needs" aria-labelledby="ops-needs-title">
      <div className="block-head">
        <h2 id="ops-needs-title">需要你处理</h2>
        <a href={routeHash({ view: 'items' })}>全部事项 →</a>
      </div>
      {empty ? <p className="empty">没有需要你处理的事。</p> : null}
      <div className="ops-cards">
        {inbox.incidents.map((incident) => <IncidentCard key={incident.name} incident={incident} now={now} />)}
        {inbox.needs_owner.map((item) => <NeedsOwnerCard key={item.name} reg={reg} item={item} now={now} />)}
      </div>
      {inbox.needs_owner_omitted > 0 ? (
        <p className="small">
          还有 {String(inbox.needs_owner_omitted)} 项，<a href={routeHash({ view: 'items', state: 'needs_owner' })}>在事项页查看</a>。
        </p>
      ) : null}
    </section>
  )
}

/** 「agent 最近处理的」: the agent's latest writes on items, newest first. */
export function ActivityTimeline({ reg, activity, now }: { reg: Reg; activity: readonly OpsActivity[]; now: Date }) {
  return (
    <section className="ops-activity" aria-labelledby="ops-activity-title">
      <h2 id="ops-activity-title" className="block-title">agent 最近处理的</h2>
      {activity.length === 0 ? (
        <p className="empty">agent 最近没有处理事项。</p>
      ) : (
        <ol className="ops-timeline">
          {activity.map((row, index) => (
            <li key={`${row.at}-${String(index)}`} className="ops-timeline-row">
              <time className="ops-timeline-at small muted" dateTime={row.at} title={formatTime(row.at, now)}>
                {formatClock(row.at)}
              </time>
              <span className="ops-timeline-text">
                {row.item !== null ? <a href={itemHash(row.item)}>{itemIdOf(row.item)}</a> : null}
                {row.app !== null ? ` · ${nameOf(reg, row.app)}` : ''} · {activityLabel(row)}
                {row.verify !== null && Object.hasOwn(VERIFY, row.verify) ? `（${(VERIFY[row.verify] as { label: string }).label}）` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  )
}

/** One switch: lowering is one click; raising takes the owner's passkey and waits for its incidents to be cleared. */
function SwitchRow({ entry }: { entry: OpsSwitch }) {
  const name = (entry.name ?? '').replace(/^opsSwitches\//, '') as SwitchName
  const lower = useOpsWrite((value: string) => api.setOpsSwitch(name, value))
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const values = SWITCHES[name].values
  const current = values.findIndex((option) => option.value === (entry.stored ?? entry.value))
  const capped = entry.stored !== null && entry.stored !== entry.value
  return (
    <div className="ops-switch" role="group" aria-labelledby={`switch-${name}`}>
      <div className="ops-switch-head">
        <span id={`switch-${name}`} className="ops-switch-title">{SWITCHES[name].title}</span>
        <span className="ops-switch-value">{switchValueLabel(name, entry.value)}</span>
      </div>
      <div className="ops-switch-options">
        {values.map((option, index) => {
          const selected = index === current
          if (index < current || current < 0) {
            return (
              <Button
                key={option.value}
                className="ops-switch-option"
                disabled={lower.isPending}
                onClick={() => {
                  setMessage(null)
                  lower.mutate(option.value, {
                    onSuccess: () => setMessage({ ok: true, text: `已调为${option.label}。` }),
                    onError: (error) => setMessage({ ok: false, text: errorText(error) }),
                  })
                }}
              >
                {option.label}
              </Button>
            )
          }
          if (selected) {
            return (
              <Button key={option.value} className="ops-switch-option" aria-pressed="true" disabled>
                {option.label}
              </Button>
            )
          }
          return (
            <ConfirmAction
              key={option.value}
              label={option.label}
              title={`把${SWITCHES[name].title}调高为「${option.label}」`}
              purpose={{ kind: 'switch', setting: name, value: option.value }}
              disabled={entry.blocked_by.length > 0}
              run={(proof) => attempt(() => api.setOpsSwitch(name, option.value, proof ?? undefined))}
              done={`已调为${option.label}。`}
            >
              <p>调高是放权：只能在 Home 上用通行密钥做。</p>
            </ConfirmAction>
          )
        })}
      </div>
      <p className="small muted">
        {entry.blocked_by.length > 0 ? `${entry.blocked_by.map((incident) => INCIDENTS[incident].title).join('、')}：清除后才能调高。` : null}
        {capped ? `已设为${switchValueLabel(name, entry.stored ?? '')}，运维策略当前只允许${switchValueLabel(name, entry.value)}。` : null}
        {entry.stored !== null && entry.changed_at !== null && entry.changed_via !== null
          ? `${VIA[entry.changed_via]} · ${entry.reason !== null && Object.hasOwn(SWITCH_REASON, entry.reason) ? (SWITCH_REASON[entry.reason] as string) : ''}`
          : '运维策略的默认值'}
      </p>
      <ActionMessage message={message} />
    </div>
  )
}

/** The agent mode and the MCP command switch. */
export function SwitchesCard({ switches }: { switches: readonly OpsSwitch[] }) {
  return (
    <section className="ops-switches card" aria-labelledby="ops-switches-title">
      <h2 id="ops-switches-title" className="block-title">开关</h2>
      {switches.map((entry) => <SwitchRow key={entry.name} entry={entry} />)}
    </section>
  )
}
