/** A ledger on real SQLite (node:sqlite) with a savepoint per transaction, as a Durable Object's storage behaves. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { OpRunSchema } from '@ziyixi/proto/ops/catalog/v1/op_catalog_pb';
import { fromWire } from '@ziyixi/proto/wire-json';
import { OP_RUNS_SCHEMA, type LedgerSql, type OpRun } from '../src/index.ts';

export const NOW = Date.parse('2026-11-28T12:00:00.000Z');
export const iso = (time: number): string => new Date(time).toISOString();

export function database(): { sql: LedgerSql; transact: <T>(fn: () => T) => T; db: DatabaseSync } {
  const db = new DatabaseSync(':memory:');
  for (const statement of OP_RUNS_SCHEMA) db.exec(statement);
  const sql: LedgerSql = {
    all: (query, ...params) =>
      db
        .prepare(query)
        .all(...(params as SQLInputValue[]))
        .map((row) => ({ ...row })),
    run: (query, ...params) => db.prepare(query).run(...(params as SQLInputValue[])),
  };
  let savepoint = 0;
  const transact = <T>(fn: () => T): T => {
    const name = `ledger_test_${String(++savepoint)}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw error;
    }
  };
  return { sql, transact, db };
}

/** A runOp input in wire JSON. */
export const input = (runId: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  run_id: runId,
  op: 'backup_now',
  target: null,
  until: null,
  reason: 'backup_stale',
  via: 'agent',
  ...extra,
});

/** An answer read back strictly with the contract's rules, as Home reads it. */
export function valid(run: OpRun | null): OpRun {
  if (run === null) throw new Error('no run');
  fromWire(OpRunSchema, run as never, { strict: true });
  return run;
}
