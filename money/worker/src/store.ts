/**
 * MoneyState's tables (../../docs/design.md "Storage"): the transactions, what everything was worth by day, and in
 * `meta` the ranges of days the ledger was given and the feed's state, over worker-kit's metered store. A range is only
 * ever replaced as a whole, inside the caller's transaction. Rows hold the owner's data: nothing here logs.
 */
import { MeteredStore, type SqlValue } from '@ziyixi/worker-kit/store';
import type { ErrorCode } from '@ziyixi/proto/money/feed/v1/ledger_feed_wire';
import { withRange, type DayRange } from './days.ts';
import type { Entry } from './ledger.ts';
import { BALANCE_IMPORT_TTL_MS, REQUEST_ID_TTL_MS } from './limits.ts';

export const SCHEMA_VERSION = 5;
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

/** Version 4: include `kind` in account_balances PK so same-name+mask accounts of different kinds stay distinct,
 * plus temporary staging tables for multi-chunk daily account balance file imports (excluded from backups). */
const SCHEMA_V4: readonly string[] = [
  `DROP TABLE IF EXISTS account_balances_v4`,
  `CREATE TABLE account_balances_v4 (
    day TEXT NOT NULL,
    account TEXT NOT NULL,
    account_ending TEXT NOT NULL,
    kind INTEGER NOT NULL,
    balance_cents INTEGER NOT NULL,
    PRIMARY KEY (day, account, account_ending, kind)
  ) WITHOUT ROWID`,
  `INSERT INTO account_balances_v4 (day, account, account_ending, kind, balance_cents)
    SELECT day, account, account_ending, kind, balance_cents FROM account_balances`,
  `DROP TABLE account_balances`,
  `ALTER TABLE account_balances_v4 RENAME TO account_balances`,
  `CREATE TABLE IF NOT EXISTS balance_import_sessions (
    session_id TEXT PRIMARY KEY,
    start_day TEXT NOT NULL,
    end_day TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS balance_import_staging (
    session_id TEXT NOT NULL,
    day TEXT NOT NULL,
    account TEXT NOT NULL,
    account_ending TEXT NOT NULL,
    kind INTEGER NOT NULL,
    balance_cents INTEGER NOT NULL,
    PRIMARY KEY (session_id, day, account, account_ending, kind)
  ) WITHOUT ROWID`,
];

/** Version 5: daily security holdings per (day, account, account_ending, security) in exact fixed-point micros. */
const SCHEMA_V5 = `CREATE TABLE IF NOT EXISTS account_holdings (
  day TEXT NOT NULL,
  account TEXT NOT NULL,
  account_ending TEXT NOT NULL,
  security TEXT NOT NULL,
  units_micros INTEGER NOT NULL,
  price_micros INTEGER NOT NULL,
  PRIMARY KEY (day, account, account_ending, security)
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

/** One security holding inside an account on one day, stored as exact fixed-point micros (10^-6). */
export interface AccountHoldingRow extends Record<string, SqlStorageValue> {
  day: string;
  account: string;
  account_ending: string;
  security: string;
  units_micros: number;
  price_micros: number;
}

/** Metadata of one temporary staged balance import session. */
export interface BalanceImportSessionRow extends Record<string, SqlStorageValue> {
  session_id: string;
  start_day: string;
  end_day: string;
  row_count: number;
  created_at: number;
  updated_at: number;
}

/** Per-account summary row computed from staged balance rows. */
export interface BalanceImportAccountRow extends Record<string, SqlStorageValue> {
  account: string;
  account_ending: string;
  kind: number;
  first_day: string;
  last_day: string;
  row_count: number;
}

/** Exact diff of a staged balance import against live account_balances in its date range. */
export interface BalanceImportDiff {
  readonly added: number;
  readonly changed: number;
  readonly deleted: number;
}

/** A transaction to store under `id`, which is unique in the whole ledger. */
export interface NewRow {
  readonly id: string;
  readonly entry: Entry;
}

/** The four kinds of hand-over: an accepted one says nothing about a refused one of another kind. */
export type HandOver = 'ledger' | 'net_worth' | 'balances' | 'holdings';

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
    if (version < 4) for (const statement of SCHEMA_V4) this.sql.exec(statement);
    if (version < 5) this.sql.exec(SCHEMA_V5);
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
    this.setUpdateTime(now);
  }

  /** Rows, balances or holdings of some days were replaced. */
  setUpdateTime(now: number): void {
    // Two changes within one millisecond are two times as well.
    this.setMeta('update_ms', String(Math.max(now, (this.updateTime() ?? 0) + 1)));
  }

  /** When days were last replaced, or null; a page reads all of them again when it is another time. */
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

  /** Every replacement, including the daily hand-over, invalidates outstanding previews in the same transaction. */
  balancesEtag(): string {
    return 'b' + (this.getMeta('balances_rev') ?? '0');
  }

  private advanceBalances(): void {
    this.setMeta('balances_rev', String(Number(this.getMeta('balances_rev') ?? '0') + 1));
  }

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
    this.advanceBalances();
  }

  /** The account balances of `range`, oldest first, then by account, last digits and kind. */
  accountBalances(range: DayRange): AccountBalanceRow[] {
    return this.all<AccountBalanceRow>(
      `SELECT * FROM account_balances WHERE day BETWEEN ? AND ? ORDER BY day, account, account_ending, kind`,
      range.start,
      range.end,
    );
  }

  /** The newest calendar day present in `account_balances`, or null when empty. */
  latestBalanceDay(): string | null {
    const rows = this.all<{ day: string | null }>(`SELECT MAX(day) AS day FROM account_balances`);
    return rows[0]?.day ?? null;
  }

  /** All account balance rows on or after `sinceDay`, oldest first (uses the leading `day` primary-key index). */
  recentAccountBalances(sinceDay: string): AccountBalanceRow[] {
    return this.all<AccountBalanceRow>(
      `SELECT * FROM account_balances WHERE day >= ? ORDER BY day, account, account_ending, kind`,
      sinceDay,
    );
  }

  /** Distinct account endings observed per normalized account name in `account_balances`. */
  accountEndingsByAccount(): Map<string, Set<string>> {
    const byAccount = new Map<string, Set<string>>();
    for (const row of this.all<{ account: string; account_ending: string }>(
      `SELECT DISTINCT account, account_ending FROM account_balances`,
    )) {
      const endings = byAccount.get(row.account) ?? new Set<string>();
      endings.add(row.account_ending);
      byAccount.set(row.account, endings);
    }
    return byAccount;
  }

  /** Up to `limit` account balances of `range`, oldest first, after the cursor (day, account, account_ending, kind). */
  balancePage(
    range: DayRange,
    after: readonly [string, string, string, number] | null,
    limit: number,
  ): AccountBalanceRow[] {
    if (after === null) {
      return this.all<AccountBalanceRow>(
        `SELECT * FROM account_balances WHERE day BETWEEN ? AND ?
         ORDER BY day, account, account_ending, kind LIMIT ?`,
        range.start,
        range.end,
        limit,
      );
    }
    const [day, account, accountEnding, kind] = after;
    return this.all<AccountBalanceRow>(
      `SELECT * FROM account_balances
       WHERE (day, account, account_ending, kind) > (?, ?, ?, ?) AND day <= ?
       ORDER BY day, account, account_ending, kind LIMIT ?`,
      day,
      account,
      accountEnding,
      kind,
      range.end,
      limit,
    );
  }

  // ---- account holdings ----------------------------------------------------------------------------------------------

  /** Makes the days of `range` hold exactly `rows`. Inside the caller's transaction. */
  replaceAccountHoldings(range: DayRange, rows: readonly AccountHoldingRow[]): void {
    this.run(`DELETE FROM account_holdings WHERE day BETWEEN ? AND ?`, range.start, range.end);
    for (const row of rows)
      this.run(
        `INSERT INTO account_holdings (day, account, account_ending, security, units_micros, price_micros)
         VALUES (?, ?, ?, ?, ?, ?)`,
        row.day,
        row.account,
        row.account_ending,
        row.security,
        row.units_micros,
        row.price_micros,
      );
  }

  /** The account holdings of `range`, oldest first, then by account, last digits and security. */
  accountHoldings(range: DayRange): AccountHoldingRow[] {
    return this.all<AccountHoldingRow>(
      `SELECT * FROM account_holdings WHERE day BETWEEN ? AND ? ORDER BY day, account, account_ending, security`,
      range.start,
      range.end,
    );
  }

  /** The newest holding strictly before `beforeDay` (within `[earliestDay, beforeDay)`) for each account+security. */
  recentHoldingsBefore(earliestDay: string, beforeDay: string): AccountHoldingRow[] {
    return this.all<AccountHoldingRow>(
      `SELECT h.* FROM account_holdings h
       JOIN (
         SELECT account, account_ending, security, MAX(day) AS max_day
         FROM account_holdings
         WHERE day >= ? AND day < ?
         GROUP BY account, account_ending, security
       ) latest
         ON h.account = latest.account
        AND h.account_ending = latest.account_ending
        AND h.security = latest.security
        AND h.day = latest.max_day`,
      earliestDay,
      beforeDay,
    );
  }

  /** Up to `limit` account holdings of `range`, oldest first, after the cursor (day, account, account_ending, security). */
  holdingPage(
    range: DayRange,
    after: readonly [string, string, string, string] | null,
    limit: number,
  ): AccountHoldingRow[] {
    if (after === null) {
      return this.all<AccountHoldingRow>(
        `SELECT * FROM account_holdings WHERE day BETWEEN ? AND ?
         ORDER BY day, account, account_ending, security LIMIT ?`,
        range.start,
        range.end,
        limit,
      );
    }
    const [day, account, accountEnding, security] = after;
    return this.all<AccountHoldingRow>(
      `SELECT * FROM account_holdings
       WHERE (day, account, account_ending, security) > (?, ?, ?, ?) AND day <= ?
       ORDER BY day, account, account_ending, security LIMIT ?`,
      day,
      account,
      accountEnding,
      security,
      range.end,
      limit,
    );
  }

  // ---- staged account balance imports --------------------------------------------------------------------------------

  /** Removes expired staging sessions and their temporary rows. */
  pruneBalanceImportSessions(now: number): void {
    const cutoff = now - BALANCE_IMPORT_TTL_MS;
    const expired = this.all<{ session_id: string }>(
      `SELECT session_id FROM balance_import_sessions WHERE updated_at <= ?`,
      cutoff,
    );
    for (const { session_id } of expired) this.deleteBalanceImportSession(session_id);
  }

  /** Deletes one staging session and all of its staged rows. */
  deleteBalanceImportSession(sessionId: string): void {
    this.run(`DELETE FROM balance_import_staging WHERE session_id = ?`, sessionId);
    this.run(`DELETE FROM balance_import_sessions WHERE session_id = ?`, sessionId);
  }

  /** Ensures at most `maxSessions` uncommitted sessions stay by dropping the oldest ones first. */
  trimBalanceImportSessions(maxSessions: number): void {
    const existing = this.all<{ session_id: string }>(
      `SELECT session_id FROM balance_import_sessions ORDER BY updated_at ASC`,
    );
    const excess = existing.length - maxSessions;
    for (let index = 0; index < excess; index++) {
      const target = existing[index];
      if (target !== undefined) this.deleteBalanceImportSession(target.session_id);
    }
  }

  /** Reads one staging session, or null when absent. */
  balanceImportSession(sessionId: string): BalanceImportSessionRow | null {
    const rows = this.all<BalanceImportSessionRow>(
      `SELECT * FROM balance_import_sessions WHERE session_id = ?`,
      sessionId,
    );
    return rows[0] ?? null;
  }

  /**
   * Appends validated rows of one chunk to a staging session inside the caller's transaction.
   * Returns `{ ok: false, duplicateRow }` with the 1-based row index if a key already exists in an earlier chunk.
   */
  stageBalanceImportChunk(
    sessionId: string,
    range: DayRange,
    rows: readonly AccountBalanceRow[],
    rowOffset: number,
    now: number,
  ): { readonly ok: true; readonly total: number } | { readonly ok: false; readonly duplicateRow: number } {
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      if (row === undefined) continue;
      try {
        this.run(
          `INSERT INTO balance_import_staging (session_id, day, account, account_ending, kind, balance_cents)
           VALUES (?, ?, ?, ?, ?, ?)`,
          sessionId,
          row.day,
          row.account,
          row.account_ending,
          row.kind,
          row.balance_cents,
        );
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          return { ok: false, duplicateRow: rowOffset + index + 1 };
        }
        throw error;
      }
    }
    const total = rowOffset + rows.length;
    if (rowOffset === 0) {
      this.run(
        `INSERT INTO balance_import_sessions (session_id, start_day, end_day, row_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        sessionId,
        range.start,
        range.end,
        total,
        now,
        now,
      );
    } else {
      this.run(
        `UPDATE balance_import_sessions SET row_count = ?, updated_at = ? WHERE session_id = ?`,
        total,
        now,
        sessionId,
      );
    }
    return { ok: true, total };
  }

  /** Counts staged rows for one session directly in SQLite. */
  balanceImportStagedCount(sessionId: string): number {
    return this.count(`SELECT COUNT(*) AS n FROM balance_import_staging WHERE session_id = ?`, sessionId);
  }

  /** Exact added, changed, and deleted counts of a staged session against live account_balances in `range`. */
  balanceImportDiff(sessionId: string, range: DayRange): BalanceImportDiff {
    const added = this.count(
      `SELECT COUNT(*) AS n FROM balance_import_staging s
       WHERE s.session_id = ?
         AND NOT EXISTS (
           SELECT 1 FROM account_balances a
           WHERE a.day = s.day AND a.account = s.account AND a.account_ending = s.account_ending AND a.kind = s.kind
         )`,
      sessionId,
    );
    const changed = this.count(
      `SELECT COUNT(*) AS n FROM balance_import_staging s
       JOIN account_balances a
         ON a.day = s.day AND a.account = s.account AND a.account_ending = s.account_ending AND a.kind = s.kind
       WHERE s.session_id = ? AND a.balance_cents != s.balance_cents`,
      sessionId,
    );
    const deleted = this.count(
      `SELECT COUNT(*) AS n FROM account_balances a
       WHERE a.day BETWEEN ? AND ?
         AND NOT EXISTS (
           SELECT 1 FROM balance_import_staging s
           WHERE s.session_id = ?
             AND s.day = a.day AND s.account = a.account AND s.account_ending = a.account_ending AND s.kind = a.kind
         )`,
      range.start,
      range.end,
      sessionId,
    );
    return { added, changed, deleted };
  }

  /** Per-account summary of a staged session, ordered by account name, last digits and kind. */
  balanceImportAccounts(sessionId: string): BalanceImportAccountRow[] {
    return this.all<BalanceImportAccountRow>(
      `SELECT account, account_ending, kind, MIN(day) AS first_day, MAX(day) AS last_day, COUNT(*) AS row_count
       FROM balance_import_staging
       WHERE session_id = ?
       GROUP BY account, account_ending, kind
       ORDER BY account, account_ending, kind`,
      sessionId,
    );
  }

  /**
   * Atomically replaces live `account_balances` in `range` from a staging session and removes the session.
   * Must be called inside the caller's single SQLite transaction. Never touches `transactions` or `net_worth`.
   */
  commitBalanceImport(sessionId: string, range: DayRange): void {
    this.run(`DELETE FROM account_balances WHERE day BETWEEN ? AND ?`, range.start, range.end);
    this.run(
      `INSERT INTO account_balances (day, account, account_ending, kind, balance_cents)
       SELECT day, account, account_ending, kind, balance_cents
       FROM balance_import_staging
       WHERE session_id = ?`,
      sessionId,
    );
    this.advanceBalances();
    this.deleteBalanceImportSession(sessionId);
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
