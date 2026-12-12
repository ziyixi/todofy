/**
 * What Home reads of the guardrails on every digest and Alarm (docs/design.md §14), apart from their write paths
 * (gate.ts): Home's own items of them and their tables' retention. HomeState holds only these pieces (and the
 * switches), so its bundle and its tick never carry the write facade until a caller does.
 *
 * - `ops_out_of_window` (critical): a second `/ops` check-in outside its windows within OUT_OF_WINDOW_SPAN_MS of
 *   another happened (a lone one, such as a late or repeated scheduled run, is only refused and audited, and the brief
 *   counts it among the refused calls); `ops_cap_exhausted` (critical): a cap was used up, the agent's or the owner's.
 *   Both stay until the owner clears them on Home (with the passkey of a later release): the switch they lowered stays
 *   down until then too. They are critical so that the brief speaks
 *   (`new_critical`) while the agent, now read-only, writes no plan.
 * - `agent_missing` (warning): the policy's number of `ops_round` slots missed in a row (lease.ts missedSlots), judged
 *   only with a valid policy while the agent mode is not off.
 */
import type { ReadRows } from '../items/audit.ts';
import type { InboxCondition } from '../items/project.ts';
import type { PolicyState } from '../ops-policy.ts';
import { DAY_MS } from '../time.ts';
import { missedSlots } from './lease.ts';
import { HOME_SOURCE } from './rules.ts';
import { REQUEST_KEEP_MS } from './schema.ts';
import type { Switches } from './switches.ts';

export const OUT_OF_WINDOW_CODE = 'ops_out_of_window';
export const CAP_EXHAUSTED_CODE = 'ops_cap_exhausted';
export const AGENT_MISSING_CODE = 'agent_missing';
/** Home's own codes of the guardrails: absent means recovered (Home's own state says so). */
export const GUARD_CODES: readonly string[] = [OUT_OF_WINDOW_CODE, CAP_EXHAUSTED_CODE, AGENT_MISSING_CODE];

/** How far back an earlier refused out-of-window check-in makes the next one an incident. */
export const OUT_OF_WINDOW_SPAN_MS = DAY_MS;

/** The check-ins refused outside their windows since `now - OUT_OF_WINDOW_SPAN_MS` (their audit rows). */
export function recentOutOfWindow(readRows: ReadRows, now: number): number {
  const [row] = readRows<{ n: number }>(
    "SELECT COUNT(*) AS n FROM ops_audit WHERE op = 'checkin_start' AND result = 'out_of_window' AND at > ?",
    now - OUT_OF_WINDOW_SPAN_MS,
  );
  return row?.n ?? 0;
}

/** Whether the agent missed the policy's number of rounds in a row (not judged while it is off or without a policy). */
export function agentMissing(switches: Switches, readRows: ReadRows, state: PolicyState, now: number): boolean {
  if (state.policy === null || switches.effective('agent_mode', state) === 'off') return false;
  const missed = missedSlots(readRows, state.policy.policy, now, switches.agentModeChangedAt());
  return missed !== null && missed >= state.policy.policy.health.agent_missing_after_missed_rounds;
}

/** Home's own conditions of the guardrails at `now` (state-tick.ts runDigest projects them beside the policy's). */
export function guardConditions(
  switches: Switches,
  readRows: ReadRows,
  state: PolicyState,
  now: number,
): InboxCondition[] {
  const conditions: InboxCondition[] = [];
  const incidents = switches.incidents();
  if (incidents.out_of_window !== undefined) {
    conditions.push({
      source: HOME_SOURCE,
      code: OUT_OF_WINDOW_CODE,
      severity: 'critical',
      metrics: { calls: incidents.out_of_window.count },
    });
  }
  if (incidents.agent_cap !== undefined || incidents.owner_cap !== undefined) {
    conditions.push({
      source: HOME_SOURCE,
      code: CAP_EXHAUSTED_CODE,
      severity: 'critical',
      metrics: { agent: incidents.agent_cap?.count ?? 0, owner: incidents.owner_cap?.count ?? 0 },
    });
  }
  if (agentMissing(switches, readRows, state, now))
    conditions.push({ source: HOME_SOURCE, code: AGENT_MISSING_CODE, severity: 'warning', metrics: {} });
  return conditions;
}

/**
 * The guardrails' retention (HomeState's Alarm), the one place their rows are deleted but at a table's own bound:
 * spent and expired decision tokens and request ids past REQUEST_KEEP_MS always; rounds and the operation ledger past
 * the policy's audit retention only with a valid policy. The newest round and the newest normally ended one stay
 * whatever their age: agent missing counts from them (lease.ts missedSlots), so an agent gone longer than the retention
 * stays missing instead of reading as one that never checked in.
 */
export function pruneGuardrails(sql: SqlStorage, state: PolicyState, now: number): void {
  sql.exec('DELETE FROM ops_tokens WHERE expires_at <= ? OR used_at IS NOT NULL', now);
  sql.exec('DELETE FROM ops_requests WHERE at < ?', now - REQUEST_KEEP_MS);
  if (state.policy === null) return;
  const before = now - state.policy.policy.retention.audit_days * DAY_MS;
  sql.exec(
    `DELETE FROM ops_rounds WHERE started_at < ? AND lease_id NOT IN (
      SELECT lease_id FROM (SELECT lease_id FROM ops_rounds ORDER BY started_at DESC LIMIT 1)
      UNION SELECT lease_id FROM (SELECT lease_id FROM ops_rounds WHERE outcome = 'ok' ORDER BY started_at DESC LIMIT 1))`,
    before,
  );
  sql.exec('DELETE FROM ops_runs WHERE at < ?', before);
}
