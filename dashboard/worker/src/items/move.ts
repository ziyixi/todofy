/**
 * The inbox of releases before the errors' cards (docs/design.md §11), moved to today's: such a store lacks the cards'
 * columns and still has those they replaced, and its items may wait for an approval or be held by an ops round, none of
 * which exists any more. Every open one starts anew, so the next tick decides who has it by its card. HomeState runs this at its start
 * whenever such a release ran last, also one put back over today's (it makes its own tables again, but the columns
 * stay), and a restore after the backup's rows are in (restore.ts), whatever release made them: a repair the backup
 * holds in progress is not continued either.
 */
import { RETIRED_TABLES } from '../guardrails/schema.ts';
import { ITEMS_TABLE, RETIRED_ITEM_COLUMNS } from './schema.ts';

/** The columns the cards brought, as schema.ts ITEM_SCHEMA declares them. */
const CARD_COLUMNS: Readonly<Record<string, string>> = {
  handler: 'TEXT',
  cause: 'TEXT',
  openings: "TEXT NOT NULL DEFAULT '[]'",
  retry_at: 'INTEGER',
  report: 'TEXT CHECK (length(report) <= 8192)',
};
/** The item only the guardrails' self-test wrote. */
const SELFTEST = "app = 'dashboard' AND code = 'ops_selftest'";
/** The `state` documents of the ops rounds: their incidents, what they suggested, and the layout their scopes came from. */
const ROUND_DOCS = "key IN ('ops_incidents', 'ops_suggestions', 'repo_layout')";

/**
 * A signature of releases before 2026-12-25 began with the severity (../attention-state.ts signature): without it, so
 * that such a release's items and reminders that were set aside stay so.
 */
export function dropSeverity(sql: SqlStorage): void {
  for (const table of [ITEMS_TABLE, 'attention_occurrences'])
    sql.exec(
      `UPDATE ${table} SET signature = json_remove(signature, '$[0]')
      WHERE CASE WHEN json_valid(signature) THEN json_array_length(signature) = 4 ELSE 0 END`,
    );
}

/** Starts every open item anew at `now`: no lock or approval, and one opening, unless it knows its own. */
export function restartItems(sql: SqlStorage, now: number): void {
  sql.exec(`DELETE FROM ${ITEMS_TABLE} WHERE ${SELFTEST}`);
  sql.exec(
    `UPDATE ${ITEMS_TABLE} SET state = 'new', state_at = ?, handler = NULL
    WHERE state IN ('in_progress', 'needs_owner', 'approved_pending_fix')`,
    now,
  );
  sql.exec(`UPDATE ${ITEMS_TABLE} SET openings = json_array(opened_at) WHERE openings = '[]'`);
  sql.exec('DELETE FROM ops_fix_locks');
  dropSeverity(sql);
  sql.exec(`DELETE FROM state WHERE ${ROUND_DOCS}`);
}

/** The columns of the items' table in a store. */
const itemColumns = (sql: SqlStorage): ReadonlySet<string> =>
  new Set(
    sql
      .exec<{ name: string }>('SELECT name FROM pragma_table_info(?)', ITEMS_TABLE)
      .toArray()
      .map((column) => column.name),
  );

/** Drops the items' columns that nothing reads any more (schema.ts RETIRED_ITEM_COLUMNS) from a store that has them. */
export function dropRetiredColumns(storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>): void {
  const { sql } = storage;
  const present = itemColumns(sql);
  const retired = RETIRED_ITEM_COLUMNS.filter((name) => present.has(name));
  if (retired.length === 0) return;
  storage.transactionSync(() => {
    for (const name of retired) sql.exec(`ALTER TABLE ${ITEMS_TABLE} DROP COLUMN ${name}`);
  });
}

/** Adds the cards' columns a store made before them lacks, drops the rounds' tables, and starts its open items anew. */
export function addCardColumns(storage: Pick<DurableObjectStorage, 'sql' | 'transactionSync'>, now: number): void {
  const { sql } = storage;
  const present = itemColumns(sql);
  const missing = Object.entries(CARD_COLUMNS).filter(([name]) => !present.has(name));
  const old = RETIRED_TABLES.filter(
    (table) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0,
  );
  if (missing.length + old.length === 0) return;
  storage.transactionSync(() => {
    for (const [name, type] of missing) sql.exec(`ALTER TABLE ${ITEMS_TABLE} ADD COLUMN ${name} ${type}`);
    for (const table of old) sql.exec(`DROP TABLE ${table}`);
    restartItems(sql, now);
  });
}
