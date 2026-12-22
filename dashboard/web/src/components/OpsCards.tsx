import type { Fact } from '@ziyixi/ui-charts';
import { Records } from '@ziyixi/ui-charts/react';
import { Info, KeyRound } from 'lucide-react';
import { useState } from 'react';
import type {
  OpsActivity,
  OpsChange,
  OpsIncident,
  OpsInbox,
  OpsItemSummary,
  OpsSwitch,
  PasskeyActivity,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { api } from '../api/client';
import { failureText } from '../api/passkey-proof';
import { useOpsWrite } from '../api/queries';
import { formatClock, formatDayTime, formatRelative, formatTime } from '../lib/format';
import {
  activityLabel,
  INCIDENTS,
  itemIdOf,
  passkeyLabel,
  passkeyPurposeLabel,
  switchOrigin,
  SWITCHES,
  switchValueLabel,
  VERIFY,
  type IncidentName,
  type SwitchName,
} from '../lib/ops-labels';
import { byDay } from '../lib/past';
import { nameOf, sourceHash, type Reg } from '../lib/registry';
import { routeHash } from '../router';
import { ActionMessage, attempt, ConfirmAction } from './OpsActions';
import { Button, Empty, Pill, Row, Rows } from './ui';

const itemHash = (name: string): string => routeHash({ view: 'items', item: itemIdOf(name) });

/** A source's name, linked to where it is shown (sourceHash); plain when it has no page. */
function SourceName({ reg, source }: { reg: Reg; source: string }) {
  const href = sourceHash(reg, source);
  return href === null ? <>{nameOf(reg, source)}</> : <a href={href}>{nameOf(reg, source)}</a>;
}

/** The code of an owner's question relayed by the assistant (worker/src/guardrails/rules.ts OWNER_QUESTION). */
const OWNER_QUESTION = 'owner_question';

/**
 * Whether an item's condition has recovered (worker/src/items/schema.ts conditionRecovered): Home saw it go away. An
 * owner's question is never active, as it has no condition of its own; the Worker tells it apart by its object (only a
 * question has one), which a summary does not carry, so its code does here.
 */
export function conditionRecovered(item: Pick<OpsItemSummary, 'active' | 'code'>): boolean {
  return !item.active && item.code !== OWNER_QUESTION;
}

/**
 * Whether an item only waits for Home to close it (worker/src/items/schema.ts awaitsClose): its condition recovered and
 * Home has a policy it can use (`policy`), without which it closes nothing; of the security class or not.
 */
export function awaitsClose(item: Pick<OpsItemSummary, 'active' | 'code'>, policy: OpsInbox['policy']): boolean {
  return conditionRecovered(item) && policy !== 'missing';
}

/**
 * What of the inbox waits for the owner, as the strip's 「有 N 件需要你处理」 and the 事项 tab's badge count it: the open
 * incidents and the items that need the owner, less those that only wait for Home to close them, critical with an
 * incident or a critical one among those items. The Worker lists those items first (worker/src/ops-home.ts), critical
 * first: once its list holds one that awaits its close, the ones it left out do too; else they count as waiting (at
 * worst some of them await their close, while the list is full of items that do not).
 */
export function ownerWaiting(inbox: Pick<OpsInbox, 'needs_owner' | 'needs_owner_omitted' | 'incidents' | 'policy'>): {
  count: number;
  critical: boolean;
} {
  const live = inbox.needs_owner.filter((item) => !awaitsClose(item, inbox.policy));
  const omitted = live.length < inbox.needs_owner.length ? 0 : inbox.needs_owner_omitted;
  return {
    count: live.length + omitted + inbox.incidents.length,
    critical: inbox.incidents.length > 0 || live.some((item) => item.severity === 'critical'),
  };
}

/** A time on a timeline: the clock today, with the day otherwise ("昨天 23:30", "11月27日 09:06"). */
export function timelineAt(iso: string, now: Date): string {
  const today = new Date(iso).toDateString() === now.toDateString();
  return today ? formatClock(iso) : formatDayTime(iso, now);
}

/**
 * The agent's health as facts: the assistant's last read, the last round, the agent mode; missed rounds and a policy
 * that is not active only when it is so.
 */
export function standingOf(inbox: OpsInbox, now: Date): Fact[] {
  const { health } = inbox;
  const agent = inbox.switches.find((entry) => entry.name === 'opsSwitches/agent_mode');
  const round = health.round_running
    ? '进行中'
    : health.last_round_result === null
      ? '还没有'
      : `${health.last_round_result === 'ok' ? '正常结束' : '未正常结束'}（${timelineAt(health.last_round_at ?? '', now)}）`;
  return [
    {
      name: '助理上次读取',
      value: health.brief_read_at === null ? '还没有' : formatRelative(health.brief_read_at, now),
    },
    { name: '上一轮运维', value: round },
    ...(agent === undefined ? [] : [{ name: 'Agent 模式', value: switchValueLabel('agent_mode', agent.value) }]),
    ...(health.agent_missing ? [{ name: 'Agent', value: '已连续错过运维轮' }] : []),
    ...(inbox.policy === 'active'
      ? []
      : [{ name: '运维策略', value: inbox.policy === 'draft' ? '草稿，Agent 最多只读' : '没有加载，Agent 已停' }]),
  ];
}

/**
 * 「生效中的改动」 (DESIGN 4.10's 「agent 当前生效的改动」): one slim line, only while there are any, each with its end or
 * 「直到你恢复」, and an undo when Home can, with a passkey (an undo ends a shed early). A switch lowered by the assistant
 * or by Home's own triggers is one too, held until the owner raises it in 开关 (with a passkey): the assistant's brief
 * lists it the same way (guardrails/gate.ts briefFacts). A window of expected usage has no undo here: it ends on 用量
 * (EndUsageWindow), which the line links to.
 */
export function ChangesLine({
  reg,
  changes,
  switches,
  now,
}: {
  reg: Reg;
  changes: readonly OpsChange[];
  switches: readonly OpsSwitch[];
  now: Date;
}) {
  const held = switches.filter(
    (entry) => entry.stored !== null && entry.changed_via !== null && entry.changed_via !== 'home',
  );
  if (changes.length === 0 && held.length === 0) return null;
  return (
    <section className="notice notice-info" aria-labelledby="ops-changes-title">
      <Info size={16} aria-hidden="true" />
      <div className="stack">
        <div className="cluster">
          <h2 id="ops-changes-title" className="small strong">
            生效中的改动
          </h2>
          <ul className="cluster" aria-labelledby="ops-changes-title">
            {changes.map((change) => (
              <li key={change.name} className="cluster">
                <span>
                  <SourceName reg={reg} source={change.app} /> · {change.op_title ?? change.op} ·{' '}
                  <span className="nowrap">
                    {change.until === null ? '直到你恢复' : `到 ${formatTime(change.until, now)}`}
                  </span>
                  {!change.undoable && change.app === 'dashboard' && change.op === 'usage_window' ? (
                    <>
                      {' · '}
                      <a href={routeHash({ view: 'usage' })}>在「用量」里结束</a>
                    </>
                  ) : null}
                </span>
                {change.undoable ? (
                  <ConfirmAction
                    label="撤销"
                    title={`撤销：${change.op_title ?? change.op}`}
                    purpose={{ kind: 'undo', change: (change.name ?? '').replace(/^opsChanges\//, '') }}
                    run={(proof) => attempt(() => api.undoOpsChange(change.name ?? '', proof ?? undefined))}
                    done="已撤销，下一次 Alarm 执行。"
                  >
                    <p>撤销后这个改动提前结束（降载解除，延后的工作恢复执行）。</p>
                  </ConfirmAction>
                ) : null}
              </li>
            ))}
            {held.map((entry) => {
              const name = (entry.name ?? '').replace(/^opsSwitches\//, '') as SwitchName;
              return (
                <li key={entry.name}>
                  {SWITCHES[name].title}：{switchValueLabel(name, entry.stored ?? '')} ·{' '}
                  {switchOrigin(entry.changed_via, entry.reason)} · 直到你在「开关」里调高
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}

/** One entry of the passkeys' line in words: what was registered or removed, or which passkey proved what. */
export function passkeyActivityText(entry: PasskeyActivity): string {
  const key = entry.label === null ? '通行密钥' : `「${passkeyLabel(entry.label)}」`;
  if (entry.event === 'registered') return `登记了${key}`;
  if (entry.event === 'removed') return `移除了${key}`;
  const details = [entry.item === null ? null : itemIdOf(entry.item), entry.target].filter((part) => part !== null);
  const purpose = entry.purpose === null ? '' : passkeyPurposeLabel(entry.purpose);
  return `${key}验证：${purpose}${details.length > 0 ? `（${details.join(' · ')}）` : ''}`;
}

/**
 * 「通行密钥」: one slim line, only while there is any, of what the owner's passkeys did lately (worker/src/ops-home.ts
 * passkeyActivity): the registrations and removals of the last 7 days and the proofs of the last 24 hours, newest first,
 * each with what it was for, and a link to the passkeys on 应用 › Home. The assistant's brief lists the same rows as
 * activity.
 */
export function PasskeyActivityLine({
  reg,
  activity,
  now,
}: {
  reg: Reg;
  activity: readonly PasskeyActivity[];
  now: Date;
}) {
  if (activity.length === 0) return null;
  const href = sourceHash(reg, 'dashboard');
  return (
    <section className="notice notice-info" aria-labelledby="passkey-activity-title">
      <KeyRound size={16} aria-hidden="true" />
      <div className="stack">
        <div className="cluster">
          <h2 id="passkey-activity-title" className="small strong">
            通行密钥
          </h2>
          <ul className="cluster" aria-labelledby="passkey-activity-title">
            {activity.map((entry, index) => (
              <li key={`${entry.at}-${String(index)}`}>
                {passkeyActivityText(entry)} · <span className="nowrap">{formatTime(entry.at, now)}</span>
              </li>
            ))}
          </ul>
          {href === null ? null : <a href={href}>管理通行密钥 →</a>}
        </div>
      </div>
    </section>
  );
}

/** One of the guardrails' incidents: what happened, what it holds down, and its clearing with a passkey. */
export function IncidentCard({ incident, now }: { incident: OpsIncident; now: Date }) {
  const name = (incident.name ?? '').replace(/^opsIncidents\//, '') as IncidentName;
  const info = INCIDENTS[name];
  return (
    <article className="card card-tone-critical" aria-labelledby={`incident-${name}`}>
      <header className="card-head">
        <h3 id={`incident-${name}`} className="card-title">
          {incident.item !== null ? <a href={itemHash(incident.item)}>{itemIdOf(incident.item)}</a> : null}
          {incident.item !== null ? ' · ' : null}
          {info.title}
        </h3>
        <Pill tone="danger">严重</Pill>
      </header>
      <p>
        {String(incident.count)} 次，最近 <span className="nowrap">{formatTime(incident.last_at, now)}</span>。
        {info.effect}
      </p>
      <footer className="card-foot">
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
  );
}

/** 「Agent 最近处理的」: the agent's latest writes on items, by day, newest first, each opening its item. */
export function ActivityRecords({ reg, activity }: { reg: Reg; activity: readonly OpsActivity[] }) {
  if (activity.length === 0) return <Empty>Agent 最近没有处理事项。</Empty>;
  const verified = (row: OpsActivity): string | null =>
    // An operation's verification; the inbox's own verify events already say theirs.
    row.verify !== null && row.op !== 'verified' && row.op !== 'verify_failed'
      ? (VERIFY[row.verify]?.label ?? null)
      : null;
  return (
    <Records
      label="Agent 最近处理的"
      groups={byDay(activity, (row) => row.at).map(([title, rows]) => ({
        title,
        note: `${String(rows.length)} 次`,
        rows: rows.map((row, index) => ({
          id: `${row.at}-${String(index)}`,
          time: formatClock(row.at),
          name: row.item === null ? 'Agent' : itemIdOf(row.item),
          text: [activityLabel(row), ...(row.app === null ? [] : [nameOf(reg, row.app)])].join('，'),
          ...(verified(row) === null ? {} : { kind: verified(row) ?? '' }),
          ...(row.item === null ? {} : { href: itemHash(row.item) }),
        })),
      }))}
    />
  );
}

/** One switch: lowering is one click; raising takes the owner's passkey and waits for its incidents to be cleared. */
function SwitchRow({ entry }: { entry: OpsSwitch }) {
  const name = (entry.name ?? '').replace(/^opsSwitches\//, '') as SwitchName;
  const lower = useOpsWrite((value: string) => api.setOpsSwitch(name, value));
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const values = SWITCHES[name].values;
  const current = values.findIndex((option) => option.value === (entry.stored ?? entry.value));
  const capped = entry.stored !== null && entry.stored !== entry.value;
  return (
    <Row
      title={<span id={`switch-${name}`}>{SWITCHES[name].title}</span>}
      aside={<span className="small">{switchValueLabel(name, entry.value)}</span>}
    >
      <div className="stack" role="group" aria-labelledby={`switch-${name}`}>
        <div className="btn-group">
          {values.map((option, index) => {
            const selected = index === current;
            if (index < current || current < 0) {
              return (
                <Button
                  key={option.value}
                  disabled={lower.isPending}
                  onClick={() => {
                    setMessage(null);
                    lower.mutate(option.value, {
                      onSuccess: () => setMessage({ ok: true, text: `已调为${option.label}。` }),
                      onError: (error) => setMessage({ ok: false, text: failureText(error) }),
                    });
                  }}
                >
                  {option.label}
                </Button>
              );
            }
            if (selected) {
              return (
                <Button key={option.value} aria-pressed="true" disabled>
                  {option.label}
                </Button>
              );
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
            );
          })}
        </div>
        <span className="small muted">
          {entry.blocked_by.length > 0
            ? `${entry.blocked_by.map((incident) => INCIDENTS[incident].title).join('、')}：清除后才能调高。`
            : null}
          {capped
            ? `已设为${switchValueLabel(name, entry.stored ?? '')}，运维策略当前只允许${switchValueLabel(name, entry.value)}。`
            : null}
          {entry.stored !== null && entry.changed_at !== null && entry.changed_via !== null
            ? switchOrigin(entry.changed_via, entry.reason)
            : '运维策略的默认值'}
        </span>
        <ActionMessage message={message} />
      </div>
    </Row>
  );
}

/** The agent mode and the MCP command switch. */
export function SwitchRows({ switches }: { switches: readonly OpsSwitch[] }) {
  return (
    <Rows>
      {switches.map((entry) => (
        <SwitchRow key={entry.name} entry={entry} />
      ))}
    </Rows>
  );
}
