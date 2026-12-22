/**
 * How long HomeState waits for its own stores (docs/service-kit.md "Dependencies"). It runs one tick, one Alarm step and
 * one write at a time (state-store.ts serialize), so a store that never answers would hold all of them, the reminders
 * included, until the platform ends the call 15 minutes later. The limits of the other apps are app.toml's
 * `[[dependencies]]`: ops-client.ts, website-sync.ts and platform-ops-client.ts for a round, @ziyixi/backup-copy for the
 * second copy.
 */
import { limited } from '@ziyixi/worker-kit/dependency';
import type { Env } from './env.ts';

/** One call of the backup bucket; a step that failed is tried again. */
export const BUCKET_WAIT_MS = 30_000;
/** The read of the pushed settings, before a call that the policy in force may refuse; without it the last one stands. */
export const SETTINGS_WAIT_MS = 5000;

/** What HomeState calls, with the limits. */
export function withLimits(env: Env): Env {
  return { ...env, ...(env.BACKUPS && { BACKUPS: limited('R2', env.BACKUPS, BUCKET_WAIT_MS) }) };
}
