/**
 * How long Tasks waits for what it calls (docs/service-kit.md). A database, a bucket or a push service that never
 * answers would hold a request, or the jobs object's alarm and every reminder with it, until the platform ends it. The
 * limits of other services are app.toml's `[[dependencies]]`.
 */
import { limited, outbound, within, type Upstream } from '@ziyixi/worker-kit/dependency';
import type { Env } from './env.ts';

/** One statement or batch. Its write may still be stored: the caller sends the same request_id again. */
export const D1_WAIT_MS = 15_000;
/** One call of the backup bucket; a step that failed is tried again. */
export const BUCKET_WAIT_MS = 30_000;
/** One read of Ops.status(): Home hears what is wrong before it stops waiting. */
export const STATUS_WAIT_MS = 5000;
/** One push to a device. */
export const PUSH_WAIT_MS = 5000;

/** A batch takes the statements D1 made, not the ones that carry the limit. */
const made = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
function limitedStatement(statement: D1PreparedStatement): D1PreparedStatement {
  const calls = limited('D1', statement, D1_WAIT_MS);
  const result = new Proxy(calls, {
    get: (target, name): unknown =>
      name === 'bind'
        ? (...values: unknown[]) => limitedStatement(statement.bind(...values))
        : Reflect.get(target, name),
  });
  made.set(result, statement);
  return result;
}
function limitedDatabase(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, name): unknown {
      if (name === 'prepare') return (sql: string) => limitedStatement(db.prepare(sql));
      if (name === 'batch')
        return (statements: D1PreparedStatement[]) =>
          within('D1', D1_WAIT_MS, db.batch(statements.map((statement) => made.get(statement) ?? statement)));
      return Reflect.get(target, name);
    },
  });
}

/** The bindings with their limits; every entry point of the Worker starts from these. */
export function withLimits(env: Env): Env {
  return {
    ...env,
    DB: limitedDatabase(env.DB),
    ...(env.BACKUPS && { BACKUPS: limited('R2', env.BACKUPS, BUCKET_WAIT_MS) }),
  };
}

/** Todofy's Mail entry: a read is asked twice, a write once. */
export function mailEntry(env: Env): Upstream | undefined {
  return env.MAIL && outbound('Todofy', env.MAIL, { attemptMs: 10_000, deadlineMs: 15_000, attempts: 2 });
}
