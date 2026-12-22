/** Every bound of the app (../../docs/design.md "Limits"); the proto states the ones a caller meets. */

/** The files of a piece, all together (Piece.file_sizes), and how many pictures it may have. */
export const FILES_MAX_BYTES = 256 * 1024 * 1024;
export const PICTURES_MAX = 400;
/** The files travel and are kept in parts of this size: small enough for one request and one object of a second copy. */
export const PART_BYTES = 16 * 1024 * 1024;
/** The most pieces the shelf holds, the deleted ones included. */
export const PIECES_MAX = 1000;

/** The most passages, lines and devices the notes of a piece hold. */
export const PASSAGES_MAX = 200;
export const STROKES_MAX = 5000;
export const DEVICES_MAX = 50;
/** The most points all its lines have together: the notes of a piece are one answer, made in the object's memory. */
export const POINTS_MAX = 500_000;
/** The most points of one line, and the most new lines one ChangeNotes brings. */
export const STROKE_POINTS_MAX = 2000;
export const NEW_STROKES_MAX = 500;
/** The most days and bars one device counts for a piece. */
export const DAYS_MAX = 3660;
export const BARS_MAX = 20_000;
export const DAY_SECONDS = 86_400;

/** Title and composer, in UTF-16 code units. */
export const TEXT_MAX = 300;
export const BEATS_PER_MINUTE = { least: 20, most: 300 } as const;
export const BEATS_PER_BAR = { least: 1, most: 16 } as const;
export const BAR_NUMBER_OFFSET_MAX = 1000;
export const STROKE_WIDTH_MAX = 500;
/** A point lies at most ten widths of its page from the page's corner, on a page a score can have. */
export const COORDINATE_MAX = 100_000;
export const PAGE_MAX = 10_000;

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;
/** A device's clock may be ahead of the server's by this much; a time further ahead is none (checks.ts). */
export const CLOCK_AHEAD_MS = 5 * MINUTE_MS;
/** A deleted piece comes back until then, and files on their way may stand still this long. */
export const PURGE_MS = 30 * DAY_MS;
/** A purged piece's files stay in the bucket as long as a backup there may name them: 30 daily ones, and some days. */
export const FILES_KEPT_MS = 35 * DAY_MS;

/** The owner API's largest request body: many long lines at once. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** The Alarm's steps come at least this far apart, and this long after a failed one. */
export const ALARM_STEP_MS = 1000;
export const ALARM_RETRY_MS = MINUTE_MS;
/** What the Alarm asks of the bucket is answered within this time. */
export const BUCKET_MS = 25_000;
