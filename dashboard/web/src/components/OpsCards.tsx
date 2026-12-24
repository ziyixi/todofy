import { dayGroups, type Fact } from '@ziyixi/ui-charts';
import { Records } from '@ziyixi/ui-charts/react';
import { Info, KeyRound } from 'lucide-react';
import { useState } from 'react';
import type {
  OpsActivity,
  OpsChange,
  OpsInbox,
  OpsSwitch,
  PasskeyActivity,
} from '@ziyixi/proto/dashboard/ui/v1/dashboard_ui_service_wire';
import { api } from '../api/client';
import { failureText } from '../api/passkey-proof';
import { useOpsWrite } from '../api/queries';
import { formatClock, formatDayTime, formatRelative, formatTime } from '../lib/format';
import {
  activityLabel,
  activityWho,
  itemIdOf,
  passkeyLabel,
  passkeyPurposeLabel,
  passkeyTargetLabel,
  switchOrigin,
  SWITCHES,
  switchValueLabel,
  type SwitchName,
} from '../lib/ops-labels';
import { nameOf, sourceHash, type Reg } from '../lib/registry';
import { signalName } from '../lib/signals';
import { routeHash } from '../router';
import { ActionMessage, attempt, ConfirmAction } from './OpsActions';
import { Button, Empty, Row, Rows } from './ui';

const itemHash = (name: string): string => routeHash({ view: 'items', item: itemIdOf(name) });

/** A source's name, linked to where it is shown (sourceHash); plain when it has no page. */
function SourceName({ reg, source }: { reg: Reg; source: string }) {
  const href = sourceHash(reg, source);
  return href === null ? <>{nameOf(reg, source)}</> : <a href={href}>{nameOf(reg, source)}</a>;
}

/** A time on a timeline: the clock today, with the day otherwise ("昨天 23:30", "11月27日 09:06"). */
export function timelineAt(iso: string, now: Date): string {
  const today = new Date(iso).toDateString() === now.toDateString();
  return today ? formatClock(iso) : formatDayTime(iso, now);
}

/**
 * How the repairs themselves are, as facts: the assistant's last read, the last time Claude came to repair; and only
 * when it is so, that the repairs are held back, that Claude does not answer, and that the rules are not in force.
 */
export function standingOf(inbox: OpsInbox, now: Date): Fact[] {
  const { health } = inbox;
  const agent = inbox.switches.find((entry) => entry.name === 'opsSwitches/agent_mode');
  const ago = (at: string | null) => (at === null ? '还没有' : formatRelative(at, now));
  return [
    { name: '助理上次读取', value: ago(health.brief_read_at) },
    { name: 'Claude 上次来修', value: ago(health.repair_seen_at ?? null) },
    ...(health.agent_stopped && agent !== undefined
      ? [{ name: '自动修复', value: `停着（${switchValueLabel('agent_mode', agent.value)}）` }]
      : []),
    ...(health.repair_unanswered ? [{ name: 'Claude', value: '叫了还没有来' }] : []),
    ...(inbox.policy === 'active'
      ? []
      : [{ name: '运维规则', value: inbox.policy === 'draft' ? '还是草稿，不会自动修' : '没有加载，不会自动修' }]),
  ];
}

/**
 * 「生效中的改动」: one slim line, only while there are any, each with its end or 「直到你恢复」, and an undo when Home
 * can, with a passkey (an undo ends a shed early). A switch lowered by the assistant or by Home's own triggers is one
 * too, held until the owner raises it in 开关 (with a passkey): the assistant's brief lists it the same way
 * (guardrails/gate.ts briefFacts). A window of expected usage has no undo here: it ends on 用量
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
                    done="已撤销，很快生效。"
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
  const details = [
    entry.item === null ? null : itemIdOf(entry.item),
    entry.target === null ? null : passkeyTargetLabel(entry.target),
  ].filter((part) => part !== null);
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

/** 「最近做了什么」: what Home and Claude did on the items lately, by day, newest first, each opening its item. */
export function ActivityRecords({ reg, activity }: { reg: Reg; activity: readonly OpsActivity[] }) {
  if (activity.length === 0) return <Empty>Home 和 Claude 最近没有动过什么。</Empty>;
  return (
    <Records
      label="最近做了什么"
      groups={dayGroups(
        activity,
        (row) => Date.parse(row.at),
        (row, time) => ({
          id: String(activity.indexOf(row)),
          time,
          name: activityWho(row),
          text: [
            activityLabel(row),
            ...(row.app === null || row.code === null
              ? []
              : [`${nameOf(reg, row.app)}的「${signalName(reg, row.app, row.code)}」`]),
          ].join('，'),
          ...(row.item === null ? {} : { kind: itemIdOf(row.item), href: itemHash(row.item) }),
        }),
        (rows) => `${String(rows.length)} 次`,
      )}
    />
  );
}

/** One switch: lowering is one click; raising takes the owner's passkey. */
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
                run={(proof) => attempt(() => api.setOpsSwitch(name, option.value, proof ?? undefined))}
                done={`已调为${option.label}。`}
              >
                <p>调高是放权：只能在 Home 上用通行密钥做。</p>
              </ConfirmAction>
            );
          })}
        </div>
        <span className="small muted">
          {capped
            ? `已设为${switchValueLabel(name, entry.stored ?? '')}，运维规则现在只允许${switchValueLabel(name, entry.value)}。`
            : null}
          {entry.stored !== null && entry.changed_at !== null && entry.changed_via !== null
            ? switchOrigin(entry.changed_via, entry.reason)
            : '运维规则的默认值'}
        </span>
        <ActionMessage message={message} />
      </div>
    </Row>
  );
}

/** 自动修复 and 经助理指挥. */
export function SwitchRows({ switches }: { switches: readonly OpsSwitch[] }) {
  return (
    <Rows>
      {switches.map((entry) => (
        <SwitchRow key={entry.name} entry={entry} />
      ))}
    </Rows>
  );
}
