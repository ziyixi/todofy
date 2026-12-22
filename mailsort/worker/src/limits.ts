/**
 * Every bound of the Worker "mailsort" in one place (../../docs/design.md §8). Workers Free: 10 ms of CPU per Worker
 * request, 30 s of CPU per Durable Object invocation (an alarm, a request) and 50 subrequests per invocation. The
 * selected model is called through Model Router once per bounded batch.
 */

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// ---- scheduling --------------------------------------------------------------------------------------------------

/** The alarm's period when nothing is waiting. */
export const ALARM_IDLE_MS = 5 * MINUTE;
/** The next alarm while a backlog waits (pending mails, intended writes). */
export const ALARM_BACKLOG_MS = 30 * SECOND;
/** How soon an API call that needs the pipeline (a new mode, a review choice) brings the alarm forward. */
export const WAKE_MS = SECOND;
/** After an alarm that threw: try again this much later. */
export const ALARM_ERROR_RETRY_MS = MINUTE;

// ---- subrequests (50 per invocation on Workers Free) --------------------------------------------------------------

/**
 * The subrequests one alarm may make (Google and Claude together), below the 50 of the platform so that a retry
 * inside the run never hits the limit. Each step checks what is left before it starts.
 */
export const ALARM_SUBREQUESTS = 40;
/**
 * Per-mail allowance for a Gmail read (with metadata fallback) and a write. One Claude request serves the batch.
 * A label's creation in Gmail before its first write is checked apart (writes.ts executeWrites).
 */
export const MAIL_SUBREQUESTS = 3;
/** Mails sent in one Claude request per alarm, subject to the remaining Gmail request budget. */
export const DRAIN_MAX = 10;
/** History pages read per alarm (each up to HISTORY_PAGE_SIZE records). */
export const HISTORY_PAGES_MAX = 3;
export const HISTORY_PAGE_SIZE = 100;
/** After a lost history cursor (404): the inbox's mails of the last two days, at most this many. */
export const RESYNC_MAX = 100;
export const RESYNC_QUERY = 'newer_than:2d';
/**
 * Automatic catch-up stays in the same two-day Inbox window and excludes existing priorities and the owner's own sent
 * mail (an Inbox copy of a self-sent message is skipped once, never listed again on every pass).
 */
export const RECENT_CLASSIFICATION_AGE_MS = 2 * DAY;
export const RECENT_CLASSIFICATION_QUERY = `${RESYNC_QUERY} -label:P1 -label:P2 -label:P3 -label:P4 -in:sent`;
/**
 * Spam rescue (owner 2026-12-07): the same two-day window of Gmail's Spam, without a priority, at most this many per
 * listing. The model's P1-P3 leave Spam for their usual place; P4 (and real junk) stays in Spam.
 */
export const SPAM_RESCUE_QUERY = `${RESYNC_QUERY} -label:P1 -label:P2 -label:P3 -label:P4`;
export const SPAM_RESCUE_MAX = 25;

// ---- Gmail reads -----------------------------------------------------------------------------------------------------

/** The most bytes of one messages.get answer the Worker reads; a larger mail is read again as metadata only. */
export const MESSAGE_MAX_BYTES = 512 * 1024;
/** The most bytes of any other Google answer (history, labels, token). */
export const RESPONSE_MAX_BYTES = 1024 * 1024;
/** A Google request's timeout. */
export const GOOGLE_TIMEOUT_MS = 15 * SECOND;
/** Consecutive refusals of the grant (invalid_grant, 401) before the Worker stops calling Google. */
export const AUTH_FAILURES_STOP = 3;

// ---- what the model reads --------------------------------------------------------------------------------------------

export const SUBJECT_CHARS = 200;
export const SENDER_CHARS = 120;
export const SNIPPET_CHARS = 300;
export const BODY_CHARS = 12000;
/** Base64 characters decoded at most (96 KiB of bytes, enough for 12000 Unicode body characters). */
export const BODY_BASE64_MAX = 128 * 1024;
/** MIME parts visited at most, and the deepest nesting. */
export const MIME_PARTS_MAX = 60;
export const MIME_DEPTH_MAX = 6;
/** A decision's masked summary, kept with its content for CONTENT_KEPT_MS. */
export const EXAMPLE_SUMMARY_CHARS = 200;

// ---- the retired replay evaluation's stored results -------------------------------------------------------------------

/** Its rows are pruned this long after it started. */
export const REPLAY_KEPT_MS = 7 * DAY;
/** GetReplayEvaluation answers at most this many cases (each evaluated mail's numbers). */
export const REPLAY_CASES_MAX = 200;

// ---- read and model failures (the shared Model Router error contract, ../../docs/design.md §4) -----------------------

/**
 * A mail whose Gmail read failed (403, unavailable), or whose model call timed out, waits RETRY_BASE_MS, doubling per
 * failure up to RETRY_MAX_MS, and is given up after MAIL_ATTEMPTS_MAX tries: 5+10+20+40+80+160 minutes, about five
 * hours. The backoff is per mail, a mail that already failed is retried alone, and the model's next turn never waits
 * longer than the owner's interval for a retry (pipeline.ts classifyDue), so one mail never holds up or fails the mail
 * behind it or the mail that arrives while it waits.
 */
export const RETRY_BASE_MS = 5 * MINUTE;
export const RETRY_MAX_MS = 6 * HOUR;
export const MAIL_ATTEMPTS_MAX = 7;
/** A content-dependent refusal (an invalid request or answer, a refusal, the output limit): a few tries only. */
export const BAD_ANSWER_ATTEMPTS_MAX = 3;
/**
 * An outage or capacity limit (unavailable, busy, maintenance, rate limit, quota, a transport failure) is nobody's
 * mail: the whole model pass waits, without attempts, MODEL_DEFER_BASE_MS doubling per consecutive deferred pass up to
 * MODEL_DEFER_MAX_MS, or the Router's Retry-After when longer; a quota at least QUOTA_WAIT_MS. Success resets it, and a
 * long outage only delays mail.
 */
export const MODEL_DEFER_BASE_MS = 5 * MINUTE;
export const MODEL_DEFER_MAX_MS = HOUR;
export const QUOTA_WAIT_MS = HOUR;
/** A configuration failure (auth, not configured, not allowed) is retried this often until a settings save. */
export const CONFIGURATION_RETRY_MS = HOUR;

// ---- writes ----------------------------------------------------------------------------------------------------------------

export const DEFAULT_RUN_WRITE_LIMIT = 10;
export const RUN_WRITE_LIMIT_MAX = 10;
export const DEFAULT_DAILY_WRITE_LIMIT = 150;
export const DAILY_WRITE_LIMIT_MAX = 500;
/**
 * Model decisions per UTC day in every mode, shadow included (pipeline.ts capWait): the rest of the day's mail waits for
 * the next day. A batch already prepared is still decided, so a day can pass it by at most DRAIN_MAX - 1.
 */
export const DAILY_DECISION_LIMIT = DAILY_WRITE_LIMIT_MAX;
/** A Gmail write is retried by this many alarms before its ledger entry fails. */
export const WRITE_ATTEMPTS_MAX = 5;
/** UndoLedgerEntries undoes at most this many entries per call. */
export const UNDO_BATCH = 20;
export const UNDO_RANGE_MAX_MS = 31 * DAY;

// ---- stores and retention -----------------------------------------------------------------------------------------------------

export const LABELS_MAX = 24;
/** Subjects, senders and summaries of decided mails (and the review queue) are kept this long. */
export const CONTENT_KEPT_MS = 14 * DAY;
/** Decisions and the ledger (IDs, labels, probabilities) are kept this long. */
export const DECISIONS_KEPT_MS = 180 * DAY;
export const REQUEST_ID_TTL_MS = DAY;
export const ERRORS_KEPT = 8;

// ---- the daily backup and its restore (backup.ts, restore.ts, ../../docs/backup.md) ---------------------------------------

/** The daily job's start, minutes after 00:00 UTC (11:41: apart from Home's half hours and the other apps' jobs). */
export const BACKUP_RUN_AT_MINUTES = 11 * 60 + 41;
/** Complete scheduled backups kept, a new scheduled one included; the newest complete manual one is kept beside them. */
export const BACKUP_KEEP = 30;
/** A part holds at most this many rows and about this many bytes of NDJSON; a step stores at most STEP_PARTS parts and STEP_BYTES. */
export const BACKUP_PART_ROWS = 5000;
export const BACKUP_PART_BYTES = 1 << 20;
export const BACKUP_STEP_PARTS = 32;
export const BACKUP_STEP_BYTES = 8 << 20;
/** While a job (or a restore) runs, its next step comes this soon; after a failed step, STEP_RETRY_MS. */
export const BACKUP_CONTINUE_MS = SECOND;
export const BACKUP_STEP_RETRY_MS = MINUTE;
/** Failed steps in a row that fail a job (or a restore); a job running longer than MAX_JOB_MS fails too. */
export const BACKUP_MAX_ERRORS = 3;
export const BACKUP_MAX_JOB_MS = 30 * MINUTE;
/**
 * A failed scheduled job starts again this much later, MAX_FAILED_JOBS times in a row, then at the next daily start;
 * a failed manual job is not retried.
 */
export const BACKUP_FAILED_RETRY_MS = 6 * HOUR;
export const BACKUP_MAX_FAILED_JOBS = 3;
/** A store without the owner's records is not backed up; it is looked at again this much later. */
export const BACKUP_EMPTY_RECHECK_MS = HOUR;
/** Ops `backup_stale` (critical): no complete backup for this long, or since the first job when there is none. */
export const BACKUP_STALE_MS = 3 * DAY;
/** A restore step loads at most this many parts and this many of their gzip bytes. */
export const RESTORE_STEP_PARTS = 8;
export const RESTORE_STEP_BYTES = 8 << 20;
/**
 * The SQLite rows (indexes included) a restore writes per UTC day: half of the account's 100,000 free rows, shared
 * with every other Durable Object. A larger store restores over several days.
 */
export const RESTORE_ROWS_PER_DAY = 50_000;

// ---- the owner API -----------------------------------------------------------------------------------------------------

/** Maximum owner request body (a saved prompt of up to 12 KiB of UTF-8 included). */
export const MAX_BODY_BYTES = 32 * 1024;
export const PAGE = 50;
export const LABEL_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
export const ID_PATTERN = /^[a-z0-9-]{1,40}$/;
/** New labels use a single English name. Older paths remain readable. */
export const LABEL_NAME_MAX = 40;
/** Legacy path limits; never used to accept a new owner-supplied label name. */
export const LABEL_DEPTH_MAX = 3;
export const LABEL_SEGMENT_MAX = 40;
export const DISPLAY_NAME_MAX = 100;
export const DESCRIPTION_MAX = 300;
/** Reserved former grouping root, used only while reading legacy paths. */
export const LEGACY_LABEL_ROOT = '分拣';
/** The flow counters (flow.ts) are kept this many UTC days, like the daily usage. */
export const FLOW_KEPT_DAYS = 400;
/** GetMailFlow answers at most this many counters. */
export const FLOW_COUNTS_MAX = 2000;
/** The model's option for "no label fits"; never a label ID. */
export const NONE = 'none';
