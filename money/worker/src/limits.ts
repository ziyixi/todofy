/** Every bound of the ledger (../../docs/design.md "Limits"); the protos state the ones a caller meets. */

/** The longest range one hand-over replaces, in days (ReplaceLedgerDaysRequest.end_day). */
export const FEED_MAX_DAYS = 93;
/** The longest range one import replaces, in days (ImportLedgerRequest.end_day). */
export const IMPORT_MAX_DAYS = 367;
/** The most transactions one import holds (ImportLedgerRequest.transactions). */
export const IMPORT_MAX_ROWS = 2000;
/** The largest and the default page of SearchTransactions. */
export const SEARCH_PAGE_MAX = 2000;
/** The longest range of net worth one call replaces or reads, in days. */
export const NET_WORTH_MAX_DAYS = 3661;
/** The most missing ranges GetLedger lists. */
export const MISSING_RANGES_MAX = 20;
/** The owner API's largest request body: an import of IMPORT_MAX_ROWS rows. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** Text bounds of a transaction, in UTF-16 code units. */
export const MERCHANT_MAX = 200;
export const LABEL_MAX = 80;

/** A range that held this many transactions and would keep fewer than half is refused (ERROR_CODE_TOO_FEW). */
export const TOO_FEW_FLOOR = 20;

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
/** A hand-over counts as today's when it reaches a day at most this old: the owner's day may be behind UTC's. */
export const FEED_REACH_MS = 2 * DAY_MS;
/** The feed is late once its last accepted hand-over is older than this: two missed daily runs. */
export const FEED_STALE_MS = 50 * HOUR_MS;
/** The backup's steps come at least this far apart. */
export const ALARM_STEP_MS = 1000;
/** After one that failed without a retry of its own. */
export const ALARM_RETRY_MS = 60_000;
/** How long a request ID is answered again (AIP-155). */
export const REQUEST_ID_TTL_MS = DAY_MS;
