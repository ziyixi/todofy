/** Every bound of the memory (../../docs/design.md "Limits"); proto/memory/ui/v1 states the ones a caller meets. */

/** The most memories the store holds, retired ones included. */
export const MEMORIES_MAX = 1000;
/** The most topics: the list is read by topic, so there are few. */
export const TOPICS_MAX = 24;
/** Text bounds of a memory, in characters. */
export const SUMMARY_MAX = 200;
export const TOPIC_MAX = 20;
export const DETAIL_MAX = 4000;
export const QUOTE_MAX = 500;
export const CUES_MAX = 12;
export const CUE_MAX = 40;
export const MUTES_MAX = 20;
export const MUTE_MAX = 120;
/** Outgoing links (`related`) per memory, and max backlinks (`referenced_by`) returned on exact lookup. */
export const RELATED_MAX = 20;
export const BACKLINKS_MAX = 24;
/** Memory Dream bounds: max ops/asks per run, text limits, pagination, and run retention (1 year weekly). */
export const DREAM_OPS_MAX = 50;
export const DREAM_ASKS_MAX = 30;
export const DREAM_SUMMARY_MAX = 300;
export const DREAM_REASON_MAX = 200;
export const DREAM_ASK_KIND_MAX = 40;
export const DREAM_RUNS_KEPT = 52;
export const DREAM_PAGE_MAX = 50;
/** How many revisions of one memory are kept, the newest. */
export const REVISIONS_KEPT = 100;

/** The largest list a reader is handed, in characters: about 250 memories. What does not fit is counted, not shown. */
export const LIST_MAX_CHARS = 12_000;
/** The most memories a search answers. */
export const MATCHES_MAX = 8;
/** A match that scores less than this share of the best one is left out. */
export const MATCH_FLOOR = 0.2;
/** Two memories that share this much of the shorter one's words are close: a new one is held back, two old ones are
 * shown for tidying. Measured on invented questions (../../docs/experiment.md). */
export const SIMILAR = 0.28;
export const SIMILAR_MAX = 3;
/** How many lines each part of the tidying shows; the rest is counted. */
export const TIDY_MAX = 8;

export const DAY_MS = 86_400_000;
/** Something under way that nothing confirmed for this long is shown as old. */
export const ONGOING_OLD_MS = 30 * DAY_MS;
/** Something without the owner's own words that nothing confirmed for this long is shown for tidying. */
export const UNQUOTED_OLD_MS = 90 * DAY_MS;

/** The largest and the default page of ListMemories and ListMemoryRevisions. */
export const PAGE_MAX = 200;
/** The longest range QueryMemoryUse reads, and how long the counts are kept, in days. */
export const USE_DAYS_MAX = 401;
/** Days without a read after which the connection of the assistants counts as broken: a scheduled run reads daily. */
export const UNREAD_DAYS = 3;
/** The largest request body. */
export const MAX_BODY_BYTES = 64 * 1024;
