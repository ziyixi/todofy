/** Every bound of the app (../../docs/design.md "Limits"); the proto states the ones a caller meets. */
import type { Method } from '@ziyixi/proto/api/catalog/v1/catalog_pb';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';

const MINUTE_MS = 60_000;
export const DAY_MS = 1440 * MINUTE_MS;

/** The page's own API. */
export const MAX_BODY_BYTES = 64 * 1024;
export const TITLE_MAX = 80;
export const PROGRAMS_MAX = 50;
export const CALLS_PAGE = { usual: 50, most: 200 } as const;

/** What a program sends with one call: the largest body any app's API takes over JSON, Model Router's. */
export const CALL_BODY_BYTES = 3 * 1024 * 1024;
/** How long an app has for its answer: a page that is taken as a picture needs most of it. */
export const CALL_MS = 60_000;
/** The same where it takes longer: a file is on its way, or a model works, which Model Router gives up to 14 minutes. */
export const LONG_CALL_MS = 15 * MINUTE_MS;
export const waitFor = ({ effect, takesFile }: Pick<Method, 'effect' | 'takesFile'>): number =>
  takesFile || effect === Effect.SPEND ? LONG_CALL_MS : CALL_MS;
/** The largest file one call sends, twice the parts the apps take a file in. */
export const CALL_FILE_BYTES = 32 * 1024 * 1024;

/** How often one program may call, in a minute of the clock. */
export const READS_PER_MINUTE = 120;
export const CHANGES_PER_MINUTE = 30;
export const RATE_WINDOW_MS = MINUTE_MS;

/** An answer is given again for its Idempotency-Key this long, when it is no larger than this. */
export const ANSWERS_KEPT_MS = DAY_MS;
export const ANSWER_BYTES = 512 * 1024;
/** A database this large keeps of a new answer only that the call was made: a tenth of what a Durable Object may hold. */
export const FULL_DATABASE_BYTES = 1024 * 1024 * 1024;

/** The calls that are listed. */
export const CALLS_KEPT_MS = 30 * DAY_MS;
export const CALLS_MAX = 20_000;

/** The Alarm's pace while something is due, and after a step that failed. */
export const ALARM_STEP_MS = 1000;
export const ALARM_RETRY_MS = MINUTE_MS;

/** What one tool answers an agent, which reads all of it, and how many methods a search lists. */
export const TOOL_ANSWER_BYTES = 256 * 1024;
export const FOUND_MAX = 50;
