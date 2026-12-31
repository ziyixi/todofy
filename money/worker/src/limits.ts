/** Every bound of the ledger (../../docs/design.md "Limits"); the protos state the ones a caller meets. */

/** The longest range one hand-over replaces, in days (ReplaceLedgerDaysRequest.end_day). */
export const FEED_MAX_DAYS = 93;
/** The longest range one import replaces, in days (ImportLedgerRequest.end_day). */
export const IMPORT_MAX_DAYS = 367;
/** The most transactions one import holds (ImportLedgerRequest.transactions). */
export const IMPORT_MAX_ROWS = 2000;
/** The largest and the default page of SearchTransactions. */
export const SEARCH_PAGE_MAX = 2000;
/** The largest and the default page of QueryAccountBalances. */
export const BALANCE_PAGE_MAX = 4000;
/** The largest and the default page of QueryAccountHoldings. */
export const HOLDING_PAGE_MAX = 4000;
/** The longest range of net worth one call replaces or reads, in days. */
export const NET_WORTH_MAX_DAYS = 3661;
/** The longest range of daily account balances one call replaces or reads, in days. */
export const ACCOUNT_BALANCES_MAX_DAYS = 3661;
/** The longest range of daily account holdings one call replaces or reads, in days. */
export const ACCOUNT_HOLDINGS_MAX_DAYS = 3661;
/** The most daily balance rows one StageBalanceImport chunk accepts. */
export const BALANCE_IMPORT_CHUNK_MAX = 5000;
/** The most daily balance rows one staged balance import session holds. */
export const BALANCE_IMPORT_MAX_ROWS = 100_000;
/** The most concurrent uncommitted balance import staging sessions kept in MoneyState. */
export const BALANCE_IMPORT_MAX_SESSIONS = 8;
/** The most missing ranges GetLedger lists. */
export const MISSING_RANGES_MAX = 20;
/** The owner API's largest request body: an import of IMPORT_MAX_ROWS rows or one balance chunk. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Text bounds of a transaction, in UTF-16 code units. */
export const MERCHANT_MAX = 200;
export const LABEL_MAX = 80;
export const SECURITY_MAX = 120;

/** A range that held this many transactions and would keep fewer than half is refused (ERROR_CODE_TOO_FEW). */
export const TOO_FEW_FLOOR = 20;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** A hand-over counts as today's when it reaches a day at most this old: the owner's day may be behind UTC's. */
export const FEED_REACH_MS = 2 * DAY_MS;
/** The feed is late once its last accepted hand-over is older than this: two missed daily runs. */
export const FEED_STALE_MS = 50 * HOUR_MS;
/** How much later than the day before's a daily hand-over may come before it counts as one that did not. */
export const HAND_OVER_GRACE_MS = 3 * HOUR_MS;
/** How long a request ID is answered again (AIP-155). */
export const REQUEST_ID_TTL_MS = DAY_MS;
/** How long an uncommitted balance import staging session stays before auto-pruning. */
export const BALANCE_IMPORT_TTL_MS = 2 * HOUR_MS;

/** Minimum consecutive calendar days an active non-zero account must stay strictly unchanged before alerting. */
export const STALE_ACCOUNT_MIN_DAYS = 20;
/** How many days of daily account balances before the latest balance day are inspected for activity and staleness. */
export const STALE_ACCOUNT_LOOKBACK_DAYS = 180;
/** Minimum distinct prior balance changes required to classify an account as historically active/fluctuating. */
export const STALE_ACCOUNT_MIN_CHANGES = 6;
/** Minimum calendar span of prior balance history before the current unchanged run. */
export const STALE_ACCOUNT_MIN_PRIOR_DAYS = 14;
/** Maximum median calendar days between consecutive prior balance changes for an active/fluctuating account. */
export const STALE_ACCOUNT_MAX_MEDIAN_GAP_DAYS = 5;
/** Maximum average calendar days per prior balance change (priorSpanDays / changeCount) for an active account. */
export const STALE_ACCOUNT_MAX_AVG_GAP_DAYS = 10;
