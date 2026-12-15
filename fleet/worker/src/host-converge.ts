/** Pure projection of root's host-converge-v1 observation (contracts/host-converge-v1) into Fleet codes and counters. */
import type { HostConvergeObservation } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';

const INTERMEDIATE: ReadonlySet<string> = new Set(['received', 'echoing', 'converging', 'confirming']);
const SUCCESS: ReadonlySet<string> = new Set(['converged', 'already_converged']);
const LOCKED_CODES: ReadonlySet<string> = new Set([
  'HOST_REVIEW_REQUIRED',
  'CONVERGE_ROLLBACK_INCOMPLETE',
  'CONVERGE_K3S_BINARY_REVIEW_REQUIRED',
  'STAGE_MISSING',
  'HOST_STATE_INVALID',
  'HOST_LOCK_INVALID',
  'AGENT_CONFIG_INVALID',
]);
const RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'HOST_BUSY',
  'REQUEST_MISSING',
  'INTENT_KEYS_UNAVAILABLE',
  'BUNDLE_INCOMPLETE',
  'TRANSPORT_UNCONFIRMED',
  'CONVERGE_UPGRADE_HELPER_RUNNING',
  'CONVERGE_CLUSTER_UNAVAILABLE',
  'BINARY_DOWNLOAD_FAILED',
]);

/** Retry streak at which a repeated retryable code marks the host blocked (contracts/host-converge-v1). */
export const HOST_CONVERGE_BLOCKED_STREAK = 3;

/** Whether a recorded arm refusal is still unresolved (no newer successful arm on an armed host). */
export function armRefusalActive(obs: HostConvergeObservation): boolean {
  if (!obs.arm_refusal) return false;
  if (!obs.armed || !obs.arm) return true;
  return Date.parse(obs.arm_refusal.update_time) > Date.parse(obs.arm.update_time);
}

/** Report codes derived solely from root's status directory observation. */
export function hostConvergeCodes(obs: HostConvergeObservation | undefined): string[] {
  if (!obs) return [];
  const codes: string[] = [];
  if (armRefusalActive(obs)) codes.push('host_arm_refused');
  const agent = obs.agent;
  if (!agent) return codes;
  if (agent.lockout || (agent.code != null && LOCKED_CODES.has(agent.code))) {
    codes.push('host_converge_locked');
  } else if (INTERMEDIATE.has(agent.state)) {
    codes.push('host_converge_in_progress');
  } else if (!SUCCESS.has(agent.state)) {
    if (agent.code != null && RETRYABLE_CODES.has(agent.code)) {
      if (agent.retry_streak >= HOST_CONVERGE_BLOCKED_STREAK) codes.push('host_converge_blocked');
    } else {
      codes.push('host_converge_failed');
    }
  }
  return codes;
}

/** Bounded numeric counters exposed on Fleet's ops-v1 status. */
export function hostConvergeCounters(obs: HostConvergeObservation | undefined): Record<string, number> {
  if (!obs) return {};
  const counters: Record<string, number> = { host_converge_armed: obs.armed ? 1 : 0 };
  const sequence = obs.agent?.sequence ?? obs.arm?.floor_sequence;
  if (typeof sequence === 'number') counters.host_converge_sequence = sequence;
  if (obs.agent && obs.agent.retry_streak > 0) counters.host_converge_retry_streak = obs.agent.retry_streak;
  return counters;
}
