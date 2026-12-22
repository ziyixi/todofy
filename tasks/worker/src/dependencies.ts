/**
 * How long Tasks waits for what it calls (docs/service-kit.md). A database or a push service that never answers would
 * hold a request, or the jobs object's alarm and every reminder with it, until the platform ends it. The limits of other
 * services are app.toml's `[[dependencies]]`, and the backup's are the plugin's.
 */
import { limitedD1 } from '@ziyixi/worker-kit/d1';
import { outbound, type Upstream } from '@ziyixi/worker-kit/dependency';
import type { Env } from './env.ts';

/** One statement or batch. Its write may still be stored: the caller sends the same request_id again. */
export const D1_WAIT_MS = 15_000;
/** One read of Ops.status(): Home hears what is wrong before it stops waiting. */
export const STATUS_WAIT_MS = 5000;
/** One push to a device. */
export const PUSH_WAIT_MS = 5000;

/** The bindings with their limits; every entry point of the Worker starts from these. */
export function withLimits(env: Env): Env {
  return { ...env, DB: limitedD1(env.DB, D1_WAIT_MS) };
}

/** Todofy's Mail entry: a read is asked twice, a write once. */
export function mailEntry(env: Env): Upstream | undefined {
  return env.MAIL && outbound('Todofy', env.MAIL, { attemptMs: 10_000, deadlineMs: 15_000, attempts: 2 });
}
