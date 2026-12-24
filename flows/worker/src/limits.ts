/** Fixed bounds of the flows Worker (app.toml [[dependencies]] and docs/design.md). */
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_INPUT_CHARS = 2000;
export const MAX_JSON_CHARS = 4000;
export const MAX_TITLE_CHARS = 500;
export const MAX_DESCRIPTION_CHARS = 12_000;
export const MAX_PASSAGE_CHARS = 16_000;

export const BUCKET_WAIT_MS = 10_000;
export const BOOKS_WAIT_MS = 10_000;
export const WATCH_WAIT_MS = 10_000;
export const TASKS_WAIT_MS = 10_000;

export const ALARM_STEP_MS = 250;
export const ALARM_RETRY_MS = 30_000;
export const RETRY_BASE_MS = 15_000;
export const RETRY_MAX_MS = 60 * 60_000;
export const WATCH_LOOKBACK_MS = 2 * 86_400_000;
export const START_STUCK_MS = 2 * 60 * 60_000;
export const MAX_RUNS_PER_TICK = 4;
/** Pages of 50 changes a poll reads, newest first: as many as the owner may leave unread. */
export const MAX_CHANGE_PAGES = 10;
/** Failed checks in a row after which Watch calls a page broken (watch.ui.v1 WatchHealth). */
export const BROKEN_AFTER_FAILURES = 3;

export const OWN_DOMAINS: readonly string[] = ['ziyixi.science'];
