/**
 * The connections whose grant needs renewing (docs/design.md §11, the brief's health): the policy dates each
 * connection's last grant and gives the grant's length (`health.grant_days`, `connections_granted`), and a dated
 * connection is due from that date plus the length less `health.renewal_after_days`, while its grant still works, so
 * the owner hears of it in time. A connection the policy does not date is not judged. Home's own `connection_renewal`
 * warning (source `dashboard`) counts the due ones; it recovers once the policy dates a newer grant.
 */
import type { InboxCondition } from './items/project.ts';
import { CONNECTION_NAMES, type ConnectionName, type PolicyState } from './ops-policy.ts';
import { DAY_MS } from './time.ts';

export const RENEWAL_CODE = 'connection_renewal';

/** The dated connections due for renewal at `now`, in CONNECTION_NAMES order; none without a valid policy. */
export function renewalDue(state: PolicyState, now: number): ConnectionName[] {
  const health = state.policy?.policy.health;
  const days = health?.grant_days;
  if (health === undefined || days === undefined) return [];
  const lead = Math.max(days - health.renewal_after_days, 0) * DAY_MS;
  return CONNECTION_NAMES.filter((name) => {
    const granted = health.connections_granted[name];
    return granted !== undefined && now >= granted + lead;
  });
}

/** Home's own condition while a connection is due (state-tick.ts runDigest projects it beside the policy's). */
export function renewalConditions(state: PolicyState, now: number): InboxCondition[] {
  const due = renewalDue(state, now);
  return due.length === 0
    ? []
    : [{ source: 'dashboard', code: RENEWAL_CODE, severity: 'warning', metrics: { connections: due.length } }];
}
