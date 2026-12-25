/**
 * MoneyState's tables (../../docs/design.md "Storage"): the transactions, what everything was worth by day, and in
 * `meta` the ranges of days the ledger was given and the feed's state, over worker-kit's metered store. A range is only
 * ever replaced as a whole, inside the caller's transaction. Rows hold the owner's data: nothing here logs.
 */
import { MeteredStore, type SqlValue } from '@ziyixi/worker-kit/store';
import type { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { withRange, type DayRange } from './days.ts';
import type { Entry } from './ledger.ts';
import { REQUEST_ID_TTL_MS } from './limits.ts';

export const SCHEMA_VERSION = 3;
export const SCHEMA_V1: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS transactions (
    id TEXT PRIMARY KEY,
    day TEXT NOT NULL,
    merchant TEXT NOT NULL,
    amount_cents INTEGER NOT NULL,
    kind INTEGER NOT NULL,
    category TEXT NOT NULL,
    parent_category TEXT NOT NULL,
    account TEXT NOT NULL,
    pending INTEGER NOT NULL,
    excluded INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS transactions_day ON transactions (day, id)`,
  `CREATE TABLE IF NOT EXISTS net_worth (
    day TEXT PRIMARY KEY,
    assets_cents INTEGER NOT NULL,
    debts_cents INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS requests (
    request_id TEXT PRIMARY KEY,
    rpc TEXT NOT NULL,
    resource TEXT NOT NULL,
    response TEXT NOT NULL,
    at INTEGER NOT NULL
  ) WITHOUT ROWID`,
];

/** Version 2: several accounts can have one name, and their last digits tell them apart. */
const SCHEMA_V2 = `ALTER TABLE transactions ADD COLUMN account_ending TEXT NOT NULL DEFAULT ''`;

/** Version 3: daily balances of each account, for transfers and accounts without transactions. */
const SCHEMA_V3 = `CREATE TABLE IF NOT EXISTS account_balances (
  day TEXT NOT NULL,
  account TEXT NOT NULL,
  account_ending TEXT NOT NULL,
  kind INTEGER NOT NULL,
  balance_cents INTEGER NOT NULL,
  PRIMARY KEY (day, account, account_ending)
) WITHOUT ROWID`;

/** A stored transaction. */
export interface TransactionRow extends Record<string, SqlStorageValue> {
  id: string;
  day: string;
  merchant: string;
  amount_cents: number;
  kind: number;
  category: string;
  parent_category: string;
  account: string;
  account_ending: string;
  pending: number;
  excluded: number;
}

/** What everything was worth on one day. */
export interface NetWorthRow extends Record<string, SqlStorageValue> {
  day: string;
  assets_cents: number;
  debts_cents: number;
}

/** One account's balance on one day. */
export interface AccountBalanceRow extends Record<string, SqlStorageValue> {
  day: string;
  account: string;
  account_ending: string;
  kind: number;
  balance_cents: number;
}

/** A transaction to store under `id`, which is unique in the whole ledger. */
export interface NewRow {
  readonly id: string;
  readonly entry: Entry;
}

/** The three kinds of hand-over: an accepted one says nothing about a refused one of another kind. */
export type HandOver = 'ledger' | 'net_worth' | 'balances';

/** The last hand-over of its kind, which the app refused. */
export interface Refusal {
  readonly kind: HandOver;
  readonly at: number;
  readonly code: ErrorCode;
}

export class Store extends MeteredStore {
  constructor(sql: SqlStorage) {
    super(sql, { requestTtlMs: REQUEST_ID_TTL_MS });
  }

  /** Creates or upgrades the schema. */
  migrate(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
    const version = Number(this.getMeta('schema_version') ?? 0);
    if (version < 1) for (const statement of SCHEMA_V1) this.sql.exec(statement);
    if (version < 2) this.sql.exec(SCHEMA_V2);
    if (version < 3) this.sql.exec(SCHEMA_V3);
    if (version !== SCHEMA_VERSION) this.setMeta('schema_version', String(SCHEMA_VERSION));
    this.takeMeter();
  }

  // ---- transactions --------------------------------------------------------------------------------------------------

  /** How many transactions the days of `range` hold. */
  held(range: DayRange): number {
    return this.count(`SELECT COUNT(*) AS n FROM transactions WHERE day BETWEEN ? AND ?`, range.start, range.end);
  }

  /** How many transactions the ledger holds. */
  total(): number {
    return this.count(`SELECT COUNT(*) AS n FROM transactions`);
  }

  /**
   * Makes the days of `range` hold exactly `rows`, and marks them as given. A row whose ID another day outside the
   * range held (the bank moved the transaction) replaces it. Inside the caller's transaction.
   */
  replaceDays(range: DayRange, rows: readonly NewRow[], now: number): void {
    this.run(`DELETE FROM transactions WHERE day BETWEEN ? AND ?`, range.start, range.end);
    for (const { id, entry } of rows) {
      const values: SqlValue[] = [
        id,
        entry.day,
        entry.merchant,
        entry.amountCents,
        entry.kind,
        entry.category,
        entry.parentCategory,
        entry.account,
        entry.accountEnding,
        entry.pending ? 1 : 0,
        entry.excluded ? 1 : 0,
      ];
      this.run(
        `INSERT OR REPLACE INTO transactions
          (id, day, merchant, amount_cents, kind, category, parent_category, account, account_ending, pending, excluded)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ...values,
      );
    }
    this.setMeta('given', JSON.stringify(withRange(this.given(), range)));
    // Two changes within one millisecond are two times as well.
    this.setMeta('update_ms', String(Math.max(now, (this.updateTime() ?? 0) + 1)));
  }

  /** When days were last replaced, or null; a page reads the rows again when it is another time. */
  updateTime(): number | null {
    const value = this.getMeta('update_ms');
    return value === null ? null : Number(value);
  }

  /** Up to `limit` transactions of the days of `range`, oldest first, after the cursor (day, id). */
  page(range: DayRange, after: readonly [string, string] | null, limit: number): TransactionRow[] {
    const [day, id] = after ?? [range.start, ''];
    return this.all<TransactionRow>(
      `SELECT * FROM transactions WHERE (day, id) > (?, ?) AND day <= ? ORDER BY day, id LIMIT ?`,
      day,
      id,
      range.end,
      limit,
    );
  }

  // ---- net worth -----------------------------------------------------------------------------------------------------

  /** Makes the days of `range` hold exactly `rows`. Inside the caller's transaction. */
  replaceNetWorth(range: DayRange, rows: readonly NetWorthRow[]): void {
    this.run(`DELETE FROM net_worth WHERE day BETWEEN ? AND ?`, range.start, range.end);
    for (const row of rows)
      this.run(
        `INSERT INTO net_worth (day, assets_cents, debts_cents) VALUES (?, ?, ?)`,
        row.day,
        row.assets_cents,
        row.debts_cents,
      );
  }

  /** The days of `range` that have a value, oldest first. */
  netWorth(range: DayRange): NetWorthRow[] {
    return this.all<NetWorthRow>(
      `SELECT * FROM net_worth WHERE day BETWEEN ? AND ? ORDER BY day`,
      range.start,
      range.end,
    );
  }

  // ---- account balances ----------------------------------------------------------------------------------------------

  /** Makes the days of `range` hold exactly `rows`. Inside the caller's transaction. */
  replaceAccountBalances(range: DayRange, rows: readonly AccountBalanceRow[]): void {
    this.run(`DELETE FROM account_balances WHERE day BETWEEN ? AND ?`, range.start, range.end);
    for (const row of rows)
      this.run(
        `INSERT INTO account_balances (day, account, account_ending, kind, balance_cents) VALUES (?, ?, ?, ?, ?)`,
        row.day,
        row.account,
        row.account_ending,
        row.kind,
        row.balance_cents,
      );
  }

  /** The account balances of `range`, oldest first, then by account and last digits. */
  accountBalances(range: DayRange): AccountBalanceRow[] {
    return this.all<AccountBalanceRow>(
      `SELECT * FROM account_balances WHERE day BETWEEN ? AND ? ORDER BY day, account, account_ending`,
      range.start,
      range.end,
    );
  }

  // ---- the days and the feed -----------------------------------------------------------------------------------------

  /** The ranges of days the ledger was given, oldest first, apart from each other. */
  given(): DayRange[] {
    return JSON.parse(this.getMeta('given') ?? '[]') as DayRange[];
  }

  /** When the assistant last handed over days up to now that the app accepted, or null. */
  feedTime(): number | null {
    const value = this.getMeta('feed_ms');
    return value === null ? null : Number(value);
  }

  /** The assistant handed over days up to now. */
  setFeedTime(now: number): void {
    this.setMeta('feed_ms', String(now));
  }

  /** The refused hand-overs after which none of their kind was accepted, oldest first: one of each kind at most. */
  private refusals(): Refusal[] {
    const held = JSON.parse(this.getMeta('refusal') ?? '[]') as Refusal[] | Omit<Refusal, 'kind'>;
    // An earlier release kept one refusal without its kind, which the next accepted ledger cleared.
    return Array.isArray(held) ? held : [{ ...held, kind: 'ledger' }];
  }

  /** The newest refused hand-over after which none of its kind was accepted, or null. */
  refusal(): Refusal | null {
    return this.refusals().at(-1) ?? null;
  }

  /** An accepted hand-over of `kind`. */
  accepted(kind: HandOver): void {
    const others = this.refusals().filter((refusal) => refusal.kind !== kind);
    if (others.length === 0) this.deleteMeta('refusal');
    else this.setMeta('refusal', JSON.stringify(others));
  }

  refused(kind: HandOver, now: number, code: ErrorCode): void {
    const others = this.refusals().filter((refusal) => refusal.kind !== kind);
    this.setMeta('refusal', JSON.stringify([...others, { kind, at: now, code }] satisfies Refusal[]));
  }

  /** Forgets the request IDs that are no longer answered again. */
  pruneRequests(now: number): void {
    this.run(`DELETE FROM requests WHERE at <= ?`, now - REQUEST_ID_TTL_MS);
  }
}
