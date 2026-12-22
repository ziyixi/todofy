/**
 * How long the store waits for what it calls (docs/service-kit.md): app.toml's `[[dependencies]]`, and the backup bucket.
 * One that never answers would hold a tool's call, or the object's alarm and with it every delivery, check and backup,
 * until the platform ends it. A write may still have been done: its tool says so, and the same request_id asks again.
 */
import { limited } from '@ziyixi/worker-kit/dependency';
import type { Env } from './env.ts';

/** Milliseconds one call of a binding may take. BACKUP_COPIES has its limit from @ziyixi/backup-copy. */
export const WAIT_MS: Readonly<Record<string, number>> = {
  BACKUPS: 30_000,
  GRAPH: 30_000,
  GRAPH_REVIEW: 30_000,
  HOME: 30_000,
  HOME_OPS_AGENT: 60_000,
  HOME_OPS_OWNER: 60_000,
  MONEY_FEED: 30_000,
  NOTES: 30_000,
  RECALL: 30_000,
  TASKS: 30_000,
  TODOFY_MAIL: 30_000,
  WATCH: 30_000,
};
/** A tool an app declares (declared-tools.ts); the slowest one reads a web page. */
const DECLARED_TOOL_WAIT_MS = 60_000;

export function withLimits(env: Env): Env {
  const bindings = Object.entries(env).map(([name, binding]: [string, unknown]) => {
    const limitMs = name.startsWith('ASSISTANT_') ? DECLARED_TOOL_WAIT_MS : WAIT_MS[name];
    return [name, limitMs === undefined ? binding : limited(name, binding as object, limitMs)];
  });
  return Object.fromEntries(bindings) as Env;
}
