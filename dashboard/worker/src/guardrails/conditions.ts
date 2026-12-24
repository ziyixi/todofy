/**
 * What Home reads of the guardrails on every digest and Alarm (docs/design.md §14), apart from their write paths
 * (gate.ts): Home's own item of them and their tables' retention.
 *
 * - `repair_unanswered`: Home woke the repair run twice and nobody came (wake.ts unanswered), judged while the agent may
 *   act. Nobody can repair this one but the owner: the plan's limits are used up, or the key no longer works.
 */
import type { InboxCondition } from '../items/project.ts';
import type { PolicyState } from '../ops-policy.ts';
import { DAY_MS } from '../time.ts';
import { HOME_SOURCE } from './rules.ts';
import { REQUEST_KEEP_MS } from './schema.ts';
import type { Switches } from './switches.ts';
import type { RepairWake } from './wake.ts';

export const REPAIR_UNANSWERED_CODE = 'repair_unanswered';
/** Home's own codes of the guardrails: absent means recovered (Home's own state says so). */
export const GUARD_CODES: readonly string[] = [REPAIR_UNANSWERED_CODE];

/** Home's own conditions of the guardrails at `now` (state-tick.ts runDigest projects them beside the policy's). */
export function guardConditions(
  switches: Switches,
  wake: Pick<RepairWake, 'unanswered'>,
  state: PolicyState,
  now: number,
): InboxCondition[] {
  if (switches.effective('agent_mode', state) !== 'allow_t1' || !wake.unanswered(now)) return [];
  return [{ source: HOME_SOURCE, code: REPAIR_UNANSWERED_CODE, severity: 'warning', metrics: {} }];
}

/**
 * The guardrails' retention (HomeState's Alarm), the one place their rows are deleted but at a table's own bound:
 * request ids past REQUEST_KEEP_MS always, the operation ledger past the policy's audit retention only with a valid
 * policy.
 */
export function pruneGuardrails(sql: SqlStorage, state: PolicyState, now: number): void {
  sql.exec('DELETE FROM ops_requests WHERE at < ?', now - REQUEST_KEEP_MS);
  if (state.policy === null) return;
  sql.exec('DELETE FROM ops_runs WHERE at < ?', now - state.policy.policy.retention.audit_days * DAY_MS);
}
