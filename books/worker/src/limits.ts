/** Every bound of the shelf (../../docs/design.md "Limits"); the protos state the ones a caller meets. */

/** The largest file of a book (Book.size_bytes). */
export const FILE_MAX_BYTES = 512 * 1024 * 1024;
/** A file travels and is kept in parts of this size: small enough for one request and for one object of a second copy. */
export const PART_BYTES = 16 * 1024 * 1024;
/** The most books the shelf holds, the deleted ones included, and the most places on it. */
export const BOOKS_MAX = 1000;
/** The most marks a book holds. */
export const MARKS_MAX = 2000;
/** The devices whose last place a book remembers, the newest first. */
export const DEVICES_MAX = 8;
/** The most stretches one RecordReading holds, and the longest time and age it may state. */
export const STRETCHES_MAX = 200;
export const READ_SECONDS_MAX = 3600;
export const AGE_SECONDS_MAX = 31_536_000;
/** A device that got no answer may say the same again until then, and it counts once: one can be offline for weeks. */
export const REQUEST_TTL_MS = 30 * 86_400_000;
/** Letters between two read stretches that still count as read: the end of a page, a picture's words. */
export const STRETCH_SLACK = 40;

/** Text bounds, in UTF-16 code units. */
export const TITLE_MAX = 300;
export const ADDRESS_MAX = 2000;
export const FOLDER_TITLE_MAX = 60;
export const BLOCK_MAX = 40;
export const DEVICE_MAX = 40;
export const QUOTE_MAX = 4000;
export const NOTE_MAX = 8000;
export const QUERY_MAX = 100;

/** The paragraphs of a book a search counts, those it shows, and the letters it shows on each side of a match. */
export const MATCHES_COUNTED = 500;
export const MATCHES_SHOWN = 6;
export const MATCH_AROUND = 48;
/** The words of a list's filter, and the longest filter: every word quoted, with its escapes. */
export const FILTER_WORDS_MAX = 5;
export const FILTER_MAX = 1200;
/** What one page of a list holds: `usual` where the caller does not say, `most` where they ask for more. */
export const PAGE_BOOKS = { usual: 20, most: 100 };
export const PAGE_MARKS = { usual: 50, most: 100 };
export const PAGE_SECTIONS = { usual: 200, most: 500 };
export const PAGE_PASSAGES = { usual: 100, most: 200 };
/** The text one page of marks or passages holds, in UTF-16 code units; a single longer one still comes whole. */
export const PAGE_LETTERS = 24_000;
/** The longest range QueryReadingDays reads, in days. */
export const DAYS_MAX = 3661;

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
/** The converter keeps a book this long after its last call about it. */
export const LEASE_MS = 10 * MINUTE_MS;
/** A conversion that ended without a result is tried this often in all. */
export const CONVERT_TRIES = 3;
/**
 * A book the converter was stopped over keeps its place and its tries this often for each try; the next stop counts as
 * one. Releases do not use that up, and a book that brings the converter to its end each time keeps no other waiting.
 */
export const FREE_STOPS = 5;
/** A book that has waited longer for the converter, or for a model to read its pages, is reported (ops-status.ts). */
export const STUCK_MS = 120 * MINUTE_MS;
/** The largest converted file, and the most of them a book has. */
export const CONVERTED_FILE_MAX_BYTES = 32 * 1024 * 1024;
export const CONVERTED_FILES_MAX = 20_000;
/** The converter's largest JSON request, and the largest picture of a scanned page. */
export const CONVERT_BODY_BYTES = 64 * 1024;
export const PAGE_PICTURE_BYTES = 1_500_000;
/**
 * A page of at least this many letters is read twice; from this share of different runs of three letters on, which is
 * about one letter in thirty, a better model reads it as well.
 */
export const CHECKED_LETTERS = 60;
export const APART = 0.1;
export const CLOSER_MODEL = 'claude-sonnet-5-5';
/** How long the usual model may look at a page, so that time is left for the better one; no look begins with less. */
export const LOOK_MS = { usual: 45_000, least: 15_000 };
/** A book whose scanned pages nobody could read just now waits this long before the converter gets it again. */
export const READER_WAIT_MS = 10 * MINUTE_MS;

/**
 * A file from a web address: how long one answer or its next bytes are waited for, how long the whole may take (the
 * platform ends an Alarm after 15 minutes), the redirects followed, how often it is tried and the time between.
 */
export const ANSWER_WAIT_MS = 30_000;
export const FETCH_MS = 12 * MINUTE_MS;
export const REDIRECTS_MAX = 5;
export const FETCH_TRIES = 3;
export const FETCH_AGAIN_MS = MINUTE_MS;
/** What a site is told of who asks. */
export const USER_AGENT = 'Mozilla/5.0 (compatible; ziyixi-books/1.0; personal reading app)';

/** More conversions than a book is given in a day: api.ts counts a new book's from the day it came. */
export const DAILY_REVISIONS = 100;

/** A deleted book comes back until then. */
export const PURGE_MS = 30 * DAY_MS;
/** The files of an older conversion stay this long: another device may have the book open. */
export const OLD_FILES_MS = DAY_MS;
/** A purged book's own file stays in the bucket as long as a backup there may name it: 30 daily ones, and some days. */
export const ORIGINAL_MS = 35 * DAY_MS;

/** The owner API's largest request body: the shelf's order with every book, a long note. */
export const MAX_BODY_BYTES = 256 * 1024;
/** The Alarm's steps come at least this far apart, and this long after a failed one. */
export const ALARM_STEP_MS = 1000;
export const ALARM_RETRY_MS = MINUTE_MS;
/**
 * How long one call of a bucket is waited for. One that never answers would hold the Alarm, and with it every backup,
 * until the platform ends it 15 minutes later; a step that failed is tried again.
 */
export const BUCKET_WAIT_MS = 30_000;
/** How long the page waits for R2 to give a converted file, twice at most. */
export const FILE_WAIT_MS = 10_000;
