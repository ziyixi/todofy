/** A limit on how long a Worker waits for its database (docs/service-kit.md). */
import { limited, within } from './dependency.ts';

/** The statement D1 made behind each one with a limit: a batch takes only those. */
const made = new WeakMap<D1PreparedStatement, D1PreparedStatement>();

function limitedStatement(statement: D1PreparedStatement, limitMs: number): D1PreparedStatement {
  const calls = limited('D1', statement, limitMs);
  const result = new Proxy(calls, {
    get: (target, name): unknown =>
      name === 'bind'
        ? (...values: unknown[]) => limitedStatement(statement.bind(...values), limitMs)
        : Reflect.get(target, name),
  });
  made.set(result, statement);
  return result;
}

/**
 * The database with every statement and every batch within `limitMs`, or DependencyTimeout. A write that was given up on
 * may be stored all the same, even later: whoever repeats it must be safe against both.
 */
export function limitedD1(db: D1Database, limitMs: number): D1Database {
  return new Proxy(db, {
    get(target, name): unknown {
      if (name === 'prepare') return (sql: string) => limitedStatement(db.prepare(sql), limitMs);
      if (name === 'batch')
        return (statements: D1PreparedStatement[]) =>
          within('D1', limitMs, db.batch(statements.map((statement) => made.get(statement) ?? statement)));
      return Reflect.get(target, name);
    },
  });
}
