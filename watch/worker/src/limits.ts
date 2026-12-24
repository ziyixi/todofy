/**
 * The value rules and bounds of the watch app (../../docs/design.md §3, §4 and §8), in one place: the Worker and
 * WatchState enforce them, the UI (../../web) imports the ones it checks before sending, and watch.ui.v1 repeats each
 * in its field's comment (proto/watch/ui/v1).
 */

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// ---- watches -------------------------------------------------------------------------------------------------------

/** The most watches the store holds: it bounds every list, each alarm's work and the Durable Object's storage. */
export const WATCHES_MAX = 50;
/** A watch ID (AIP-122): 1-40 characters of a-z, 0-9 and `-`, starting with a letter. */
export const WATCH_ID_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
/** A change ID: 16 characters of a-z and 0-9 (9 of time, 7 random), ordered by creation. */
export const CHANGE_ID_PATTERN = /^[a-z0-9]{16}$/;
export const DISPLAY_NAME_MAX = 80;
export const URI_MAX = 2048;
export const SELECTORS_MAX = 10;
export const SELECTOR_MAX = 200;
export const IGNORED_LINES_MAX = 100;
export const IGNORED_LINE_MAX = 300;
export const TRIGGER_TEXT_MAX = 200;
export const NUMBER_LABEL_MAX = 100;
export const LOCALE_MAX = 100;
export const AI_INTENT_MAX = 200;
export const JSON_PATH_STEPS_MAX = 16;
/** A BlockSource: its fingerprint, its selector and the text it had when it was picked, in characters. */
export const BLOCK_PRINT_MAX = 4000;
export const BLOCK_SELECTOR_MAX = 1000;
export const BLOCK_TEXT_MAX = 300;
/** The name CapturePage proposes for a watch of a block, in characters. */
export const BLOCK_TITLE_MAX = 24;
export const DEFAULT_LOCALE = 'zh-CN,zh;q=0.9,en;q=0.8';

/** check_interval_minutes: default and range, for HTTP and for the browser (whose daily seconds are scarce). */
export const INTERVAL = {
  http: { defaultMinutes: 360, min: 60, max: 10_080 },
  browser: { defaultMinutes: 1440, min: 360, max: 10_080 },
} as const;
/** Every scheduled check moves by up to this share of its interval, either way (deterministic per watch and slot). */
export const JITTER = 0.1;

/** AnyChangeTrigger and NewItemTrigger bounds. */
export const MIN_CHANGED_LINES_MAX = 1000;
export const MIN_NEW_ITEMS_MAX = 100;
export const CHANGE_PERCENT_MAX = 10_000;
/** PictureTrigger's share of the picture when the owner sets none, in percent. */
export const PICTURE_PERCENT_DEFAULT = 1;

/**
 * Stability: how long after a page differs it is read again, in minutes. The default is the one read sooner than
 * URL_MIN_SPACING_MS (docs/design.md §4); the owner may set a longer delay.
 */
export const CONFIRM_DELAY = { defaultMinutes: 1, min: 15, max: 120 } as const;
/** A pending change whose confirmation shows another version this many times is decided against its latest version. */
export const CONFIRM_ATTEMPTS_MAX = 3;
/**
 * The confirmation window of a pending change, in confirmation delays (each at least the URL's spacing) from its
 * detection, plus the URL's spacing:
 * within it a failed confirmation fetch is retried at the confirmation pace and A -> B -> A is a flicker; past it the
 * watch returns to its regular interval and the change is decided as it was seen.
 */
export const CONFIRM_WINDOW_DELAYS = CONFIRM_ATTEMPTS_MAX + 1;

/** The reads of a judged page that are remembered since its last report, the notified state included (reads.ts). */
export const READS_KEPT = 8;
/** A new notified state's own second read, a minute later, teaches what moves by itself; after this it is a check. */
export const LEARNING_MS = 10 * MINUTE;
/** A judged page interrupts at most this often within a day; what it reports after that waits for the digest. */
export const URGENT_PER_DAY = 2;

/** Shadow mode runs this long from the write that sets it. */
export const SHADOW_PERIOD_MS = 7 * DAY;

// ---- etiquette (docs/design.md §4) ------------------------------------------------------------------------------

/** The same URL is never fetched again sooner than this (an owner's check included), but for one reread. */
export const URL_MIN_SPACING_MS = 15 * MINUTE;
/**
 * The one exception: a page that differs, or a watch's first text, is read once more this long after. Never twice in a
 * row (`watches.reread` is cleared as the request is made), so a URL is asked at most twice in URL_MIN_SPACING_MS.
 */
export const REREAD_SPACING_MS = MINUTE;
/** One request at a time per host, and this long between the starts of two requests to it. */
export const HOST_SPACING_MS = 30 * SECOND;
/** A 429 or 503 without a usable Retry-After backs off this long, doubling per repeat up to the cap. */
export const BACKOFF_BASE_MS = 15 * MINUTE;
export const BACKOFF_MAX_MS = DAY;
/** A Retry-After longer than this is read as this. */
export const RETRY_AFTER_MAX_MS = 7 * DAY;
/** robots.txt is cached this long; a 5xx answer (read as "disallow everything") only this long. */
export const ROBOTS_TTL_MS = DAY;
export const ROBOTS_ERROR_TTL_MS = HOUR;
export const ROBOTS_MAX_BYTES = 512 * 1024;
/** The robots.txt product token of this agent, and the User-Agent it sends (no address in it). */
export const ROBOTS_AGENT = 'ziyixi-watch';
export const USER_AGENT = 'Mozilla/5.0 (compatible; ziyixi-watch/1.0; personal page-change monitor)';

/** One response: at most this many bytes, within this many milliseconds (the timer is always cleared). */
export const FETCH_MAX_BYTES = 2 * 1024 * 1024;
export const FETCH_TIMEOUT_MS = 15 * SECOND;
export const MAX_REDIRECTS = 5;

/** Each alarm: at most this many external requests (pages, robots.txt, redirects) and this much wall time. */
export const ALARM_FETCH_BUDGET = 40;
/**
 * Each alarm reads at most this many body bytes (a check starts only with FETCH_MAX_BYTES left for each check in
 * flight): parsing is what costs CPU, about 0.35 s per 2 MiB page on the reference machine, so a pass stays at a few
 * seconds of the 30 s a Durable Object invocation may use (test/runtime/cpu.test.ts).
 */
export const ALARM_BYTES_BUDGET = 24 * 1024 * 1024;
export const ALARM_WALL_BUDGET_MS = 8 * MINUTE;
/** A check that might still need FETCH_TIMEOUT_MS is not started this close to the wall budget. */
export const ALARM_START_MARGIN_MS = 2 * FETCH_TIMEOUT_MS;
/** Watches checked at the same time in one alarm (each on another host): each holds REQUESTS_PER_CHECK (obtain.ts). */
export const ALARM_CONCURRENCY = 3;
/** The most due watches one alarm looks at. */
export const ALARM_DUE_MAX = 60;
/** The next alarm after one that failed unexpectedly, and the longest sleep while nothing is due. */
export const ALARM_ERROR_RETRY_MS = 5 * MINUTE;
export const ALARM_IDLE_MS = 6 * HOUR;
/** A woken alarm (an owner's write, a check request) runs this soon. */
export const WAKE_MS = SECOND;
/**
 * How long one call of the evidence bucket is waited for. One that never answers would hold the alarm, and with it every
 * check, until the platform ends it 15 minutes later. A check goes on without its evidence.
 */
export const BUCKET_WAIT_MS = 30 * SECOND;

// ---- the health gate and the pipeline (docs/design.md §5) ------------------------------------------------------

/** The extracted text of an HTML page must hold at least this many characters. */
export const MIN_TEXT_CHARS = 20;
/** Mojibake: at least this many U+FFFD characters and more than this share of the text. */
export const MOJIBAKE_MIN_COUNT = 3;
export const MOJIBAKE_RATIO = 0.01;
/** Failed checks in a row that make a watch BROKEN (and enqueue its digest line). */
export const BROKEN_AFTER_FAILURES = 3;
/** A watch broken this long is paused by the Worker. */
export const AUTO_PAUSE_AFTER_MS = 14 * DAY;
/**
 * The lines one snapshot keeps, each at most LINE_MAX characters; a snapshot is at most SNAPSHOT_MAX_GZIP bytes, which
 * holds the whole text of nearly every page of FETCH_MAX_BYTES (a row holds 2 MB at most).
 */
export const LINES_MAX = 5000;
export const LINE_MAX = 2000;
export const SNAPSHOT_MAX_GZIP = 512 * 1024;
/** Snapshots kept per watch (the notified state and a pending candidate are always kept besides). */
export const SNAPSHOTS_KEPT = 20;
/** Feed and JSON items kept per snapshot. */
export const ITEMS_MAX = 500;
/** The diff: its edit search stops beyond this many edits (the result is then a plain set difference). */
export const DIFF_MAX_EDITS = 1000;
/**
 * A change keeps at most this many diff lines of at most this many characters, and at most DIFF_JSON_MAX bytes of them
 * as stored (UTF-8 JSON): 200 lines of 500 CJK characters would be ~300 KB a row.
 */
export const DIFF_LINES_KEPT = 200;
export const DIFF_LINE_MAX = 500;
export const DIFF_JSON_MAX = 32 * 1024;
/**
 * Changes kept per watch: suppressed ones, and all of them. Over CHANGES_KEPT the oldest acknowledged ones go first,
 * then suppressed ones, then confirmed ones beyond the CONFIRMED_KEPT newest (never a pending one).
 */
export const SUPPRESSED_KEPT = 50;
export const CHANGES_KEPT = 200;
export const CONFIRMED_KEPT = 50;
/**
 * GetActivity answers this many days of hourly counts: 28 of the owner's days, wherever today began, and they are kept
 * a week longer (activity.ts).
 */
export const ACTIVITY_SHOWN_MS = 29 * DAY;
export const ACTIVITY_KEPT_MS = 36 * DAY;

// ---- the browser (Browser Run, docs/design.md §4) -----------------------------------------------------------------

/** The app's own daily ledger of browser time, under Browser Run's 10 minutes a day for the whole account. */
export const BROWSER_DAILY_MS = 480 * SECOND;
/** What one render is assumed to cost before it reports its time (a render is not started without it left). */
export const BROWSER_RESERVE_MS = 15 * SECOND;
/** Workers Free Browser Sessions allow one new browser every 20 seconds. */
export const BROWSER_SPACING_MS = 20 * SECOND;
/** A render that finds one block, or that lists a page's blocks, may take this much longer than a plain one. */
export const BLOCK_EXTRA_MS = 10 * SECOND;
export const CAPTURE_EXTRA_MS = 15 * SECOND;
/**
 * A block that a plain request reads is looked up in the browser again this long after the last time, sooner once its
 * text has changed since; one that only the browser reads is tried by a plain request again after as long.
 */
export const BLOCK_LOOKUP_MS = 7 * DAY;
export const BLOCK_CHANGED_LOOKUP_MS = DAY;
/** CapturePage: the pixels of a page from its top, its blocks, and its JPEG (a row of the store holds 2 MB). */
export const CAPTURE_HEIGHT_MAX = 10_000;
export const CAPTURE_BLOCKS_MAX = 1000;
export const CAPTURE_IMAGE_MAX = 1_600_000;
export const CAPTURE_LIKELY_MAX = 6;

// ---- the owner API -----------------------------------------------------------------------------------------------

/** The largest request body the owner API reads. */
export const MAX_BODY_BYTES = 64 * 1024;
/** ListWatches and ListChanges: the default and largest page. */
export const WATCH_PAGE = 50;
export const CHANGE_PAGE = 50;
/** AcknowledgeChanges and UnacknowledgeChanges: the most changes of one call; their names fit in MAX_BODY_BYTES. */
export const ACKNOWLEDGE_MAX = 500;
/** ListWatches filter: at most this many characters and literals. */
export const FILTER_MAX = 200;
export const FILTER_LITERALS_MAX = 8;
/** A request_id is answered with its first response for this long (AIP-155). */
export const REQUEST_ID_TTL_MS = DAY;
/** PreviewWatch: a page fetched this recently is previewed again from its stored fetch (no new request). */
export const PREVIEW_CACHE_MS = URL_MIN_SPACING_MS;
export const PREVIEW_CACHE_ENTRIES = 4;
/** PreviewWatch answers at most this many blocks, lines and items. */
export const PREVIEW_BLOCKS_MAX = 200;
export const PREVIEW_LINES_MAX = 300;
export const PREVIEW_ITEMS_MAX = 100;
export const PREVIEW_TEXT_MAX = 300;

// ---- notifications (docs/design.md §7: the outbox and the Tasks sink) ----------------------------------------------

/**
 * From this moment on 自动化 tells the owner (flows/definitions/page_changed.yaml and page_broken.yaml name the same
 * one in `start.from`): a change by when it was confirmed, a failure by its first failed check. Earlier ones stay ours.
 */
export const TOLD_BY_FLOWS_FROM = Date.parse('2026-12-24T07:00:00Z');
/** Settled feed history keeps this window/cap; undelivered Tasks outbox rows wait for handoff. */
export const NOTIFICATIONS_KEPT_MS = 30 * DAY;
export const NOTIFICATIONS_MAX = 500;
/** The daily digest is frozen at the first alarm at or after this UTC hour (07:00 in California, 22:00 in Beijing). */
export const DIGEST_UTC_HOUR = 14;
/**
 * The tasks this app creates per UTC day (its own budget; Tasks' TaskInbox refuses a 21st of a source with
 * daily_limit). The sink freezes an urgent task only while the tasks still open (of any day: a failure carries them
 * over) plus those created this UTC day, plus one slot for a digest not yet frozen today, stay below it: 9 urgent tasks
 * on a normal day. An urgent change past that waits for the digest, which is sent before any urgent task (tasks.ts).
 */
export const INTENTS_PER_DAY = 10;
/** A task's title, and each subtask's, in code points (TaskInbox allows 500 UTF-16 code units). */
export const TASK_TITLE_MAX = 200;
/** Subtasks of the digest's task (TaskInbox's maximum). */
export const SUBTASKS_MAX = 30;
/** Frozen evidence around changed lines, per side. */
export const CONTEXT_LINES_MAX = 40;
export const CONTEXT_JSON_MAX = 8 * 1024;
export const CONTEXT_NEIGHBORS = 2;
