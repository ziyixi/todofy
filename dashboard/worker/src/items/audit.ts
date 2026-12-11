/**
 * The inbox's audit (docs/design.md §11): one `ops_audit` row per write, a refused one included: the connection it came
 * through, the lease (the agent's round) or request id it carried, the item, the rule it cited, the operation or event,
 * its bounded parameters, the result and the verification. Codes, numbers and ids only. Rows are kept as long as the ops
 * policy says and pruned by HomeState's Alarm (store.ts prune); the brief reads a window of them (brief.ts).
 */
import { checkParams, isCode, isId, VIAS, type Scalar, type Via } from './schema.ts';

/** Who wrote: the connection, the lease or request id it came with (at least one), and the rule it cited. */
export interface AuditRef {
  readonly via: Via;
  readonly lease_id?: string;
  readonly request_id?: string;
  readonly rule_id?: string;
}

export interface AuditEntry {
  readonly at: number;
  readonly ref: AuditRef;
  readonly item: number | null;
  /** The catalog operation or the machine's event. */
  readonly op: string;
  readonly params: Readonly<Record<string, Scalar>>;
  /** `ok`, or the refusal or failure code. */
  readonly result: string;
  readonly verify: string | null;
}

/** An audit row as the brief reads it, with its item's app and code (null without one). */
export interface ActivityRow extends Record<string, SqlStorageValue> {
  at: number;
  via: Via;
  item: number | null;
  app: string | null;
  code: string | null;
  op: string;
  result: string;
  verify: string | null;
}

export type ReadRows = <T extends Record<string, SqlStorageValue>>(query: string, ...values: SqlStorageValue[]) => T[];

/** A reference of the closed schema: a known connection, a lease or request id, ids and a rule id by their formats. */
export function refValid(ref: AuditRef): boolean {
  const ids = [ref.lease_id, ref.request_id].filter((id) => id !== undefined);
  return (
    VIAS.includes(ref.via) && ids.length > 0 && ids.every(isId) && (ref.rule_id === undefined || isId(ref.rule_id))
  );
}

/** Writes one row; a value outside the closed schema is a bug and throws, so the caller's transaction writes nothing. */
export function recordAudit(sql: SqlStorage, entry: AuditEntry): void {
  const params = checkParams(entry.params);
  const valid =
    refValid(entry.ref) &&
    (entry.item === null || Number.isSafeInteger(entry.item)) &&
    isCode(entry.op) &&
    params !== null &&
    isCode(entry.result) &&
    (entry.verify === null || isCode(entry.verify));
  if (!valid) throw new Error('invalid_audit');
  sql.exec(
    'INSERT INTO ops_audit (at, via, lease_id, request_id, item, rule_id, op, params, result, verify) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    entry.at,
    entry.ref.via,
    entry.ref.lease_id ?? null,
    entry.ref.request_id ?? null,
    entry.item,
    entry.ref.rule_id ?? null,
    entry.op,
    JSON.stringify(params),
    entry.result,
    entry.verify,
  );
}

/** The newest `limit` rows at or after `since`, newest first, with their items' app and code. */
export function auditWindow(readRows: ReadRows, since: number, limit: number): ActivityRow[] {
  return readRows<ActivityRow>(
    `SELECT a.at AS at, a.via AS via, a.item AS item, i.app AS app, i.code AS code, a.op AS op, a.result AS result,
      a.verify AS verify FROM ops_audit a LEFT JOIN ops_items i ON i.number = a.item WHERE a.at >= ? ORDER BY a.at DESC, a.rowid DESC LIMIT ?`,
    since,
    limit,
  );
}

/** The successful rows at or after `since`, counted by operation or event. */
export function auditCounts(readRows: ReadRows, since: number): Record<string, number> {
  const rows = readRows<{ op: string; n: number }>(
    "SELECT op, count(*) AS n FROM ops_audit WHERE at >= ? AND result = 'ok' GROUP BY op ORDER BY op",
    since,
  );
  return Object.fromEntries(rows.map((row) => [row.op, row.n]));
}

/** Drops the rows older than `before` (HomeState's Alarm, by the policy's audit retention). */
export function pruneAudit(sql: SqlStorage, before: number): void {
  sql.exec('DELETE FROM ops_audit WHERE at < ?', before);
}
