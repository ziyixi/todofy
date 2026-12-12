/**
 * `/ops-owner`'s request ids (docs/design.md §14, DESIGN 4.2 #6): every write carries one, and the same id answers its
 * first result again without doing anything, as long as schema.ts REQUEST_KEEP_MS (past any cap day; the Alarm drops
 * older ones: conditions.ts). The id is bound to its
 * request: the same id with another request is `request_conflict`. Each answered write keeps its cap class and
 * whether it was taken, which the owner's caps count (caps.ts). At most REQUESTS_MAX ids are kept: at the bound a
 * refused write's id goes first, then a taken one no cap counts (`exempt`: lowering a switch, Home's own writes), and a
 * counted one only last, oldest first. So neither refusals nor free writes, which nothing limits, push a counted write
 * out of the caps' count; the counted ones are bounded by the owner's total cap per cap day.
 */
import type { ReadRows } from '../items/audit.ts';
import { OWNER_CLASSES, type OwnerClass, type OwnerCounts } from './caps.ts';
import { REQUESTS_MAX, RESULT_MAX } from './schema.ts';

export type Replay =
  { readonly kind: 'new' } | { readonly kind: 'replay'; readonly result: unknown } | { readonly kind: 'conflict' };

export class Requests {
  private readonly sql: SqlStorage;
  private readonly readRows: ReadRows;

  constructor(sql: SqlStorage, readRows: ReadRows) {
    this.sql = sql;
    this.readRows = readRows;
  }

  /** What request `requestId` of `digest` (the request's hash) is: new, answered before, or another request's id. */
  replay(requestId: string, digest: string): Replay {
    const row = this.readRows<{ digest: string; result: string }>(
      'SELECT digest, result FROM ops_requests WHERE request_id = ?',
      requestId,
    )[0];
    if (row === undefined) return { kind: 'new' };
    return row.digest === digest ? { kind: 'replay', result: JSON.parse(row.result) as unknown } : { kind: 'conflict' };
  }

  /** Keeps the answer of request `requestId`: its class and whether it was taken (`ok`) count towards the owner's caps. */
  remember(requestId: string, digest: string, kind: OwnerClass, result: { readonly ok: boolean }, now: number): void {
    const text = JSON.stringify(result);
    if (text.length > RESULT_MAX) throw new Error('result_too_large');
    const kept = this.readRows<{ n: number }>('SELECT count(*) AS n FROM ops_requests')[0]?.n ?? 0;
    if (kept >= REQUESTS_MAX) {
      this.sql.exec(
        `DELETE FROM ops_requests WHERE request_id IN (SELECT request_id FROM ops_requests
        ORDER BY ok = 1 AND class <> 'exempt', ok, at, request_id LIMIT ?)`,
        kept - REQUESTS_MAX + 1,
      );
    }
    this.sql.exec(
      'INSERT INTO ops_requests (request_id, at, digest, class, ok, result) VALUES (?, ?, ?, ?, ?, ?)',
      requestId,
      now,
      digest,
      kind,
      result.ok ? 1 : 0,
      text,
    );
  }

  /** The taken writes since `since`, by class. */
  counts(since: number): OwnerCounts {
    const rows = this.readRows<{ class: string; n: number }>(
      'SELECT class, count(*) AS n FROM ops_requests WHERE at >= ? AND ok = 1 GROUP BY class',
      since,
    );
    const counts = Object.fromEntries(OWNER_CLASSES.map((kind) => [kind, 0])) as Record<OwnerClass, number>;
    for (const row of rows)
      if ((OWNER_CLASSES as readonly string[]).includes(row.class)) counts[row.class as OwnerClass] = row.n;
    return counts;
  }
}
