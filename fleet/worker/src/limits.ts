/**
 * What the Worker and the UI (../../web) judge the same way: the state of Newsletter's settings on the server.
 */
import type { NewsletterConfigSync } from '@ziyixi/proto/fleet/telemetry/v1/host_report_wire';

export const CONFIG_CHECK_STALE_MS = 30 * 60_000;
export type ConfigState = 'current' | 'pending' | 'failed' | 'stale' | 'pinned' | 'unobserved';

/** Compare only the last observed target; a later publication is outside this report's evidence. */
export function configState(config: NewsletterConfigSync | null | undefined, now: number): ConfigState {
  if (config?.error) return 'failed';
  if (!config?.last_attempt_time) return 'unobserved';
  const attempt = Date.parse(config.last_attempt_time);
  if (attempt > now + 120_000) return 'unobserved';
  if (now - attempt > CONFIG_CHECK_STALE_MS) return 'stale';
  if (!config.active_revision || !config.active_digest) return 'unobserved';
  if (config.pinned_digest) return config.active_digest === config.pinned_digest ? 'pinned' : 'pending';
  if (!config.wanted_revision || !config.wanted_digest) return 'unobserved';
  return config.active_revision === config.wanted_revision && config.active_digest === config.wanted_digest
    ? 'current'
    : 'pending';
}
