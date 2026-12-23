/**
 * What a failed model request means, by the Model Router's error contract. Every app handles the four kinds the same way:
 *
 *   configuration   only a settings or credential change helps: hold everything, charge no item
 *   content         this input or this answer is bad: count the item's attempts, with a small cap
 *   timeout         count the item's attempts, with the ordinary cap
 *   infrastructure  an outage or a capacity limit, nobody's fault: hold everything, charge no item
 *
 * testdata/failures.json is the table both languages are held to.
 */
import { Code } from '@ziyixi/proto/rpc-status';

export type FailureKind = 'configuration' | 'content' | 'timeout' | 'infrastructure';

/** Tokens and list price of one request, failed ones included. */
export interface AiUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  /** 0 for a subscription, which has no price per call; undefined for a model the Router has no price of. */
  readonly costMicros: number | undefined;
}

/** What the Router said: codes and numbers only, never a message. */
export interface Refusal {
  /** The Router's reason, e.g. `MODEL_UNAVAILABLE`; empty when it gave none. */
  readonly reason: string;
  /** google.rpc.Code: 14 (UNAVAILABLE) for a transport failure, 2 (UNKNOWN) for one found on this side. */
  readonly rpcCode: number;
  /** The HTTP status when the Router answered with one instead of a result. */
  readonly httpStatus?: number;
}

type Meaning = readonly [kind: FailureKind, code: string];

const UNAVAILABLE: Meaning = ['infrastructure', 'unavailable'];
const REASONS: Readonly<Record<string, Meaning>> = {
  MODEL_AUTH: ['configuration', 'auth'],
  MODEL_NOT_CONFIGURED: ['configuration', 'not_configured'],
  MODEL_NOT_ALLOWED: ['configuration', 'not_allowed'],
  MODEL_SPEND_LIMIT: ['configuration', 'spend_limit'],
  CALLER_SPEND_LIMIT: ['configuration', 'spend_limit'],
  MODEL_INVALID_REQUEST: ['content', 'bad_input'],
  MODEL_UNSUPPORTED_TOOL: ['content', 'bad_answer'],
  MODEL_INVALID_ANSWER: ['content', 'bad_answer'],
  MODEL_REFUSED: ['content', 'bad_answer'],
  MODEL_OUTPUT_LIMIT: ['content', 'bad_answer'],
  MODEL_TIMEOUT: ['timeout', 'timeout'],
  MODEL_QUOTA: ['infrastructure', 'quota'],
  MODEL_RATE_LIMIT: ['infrastructure', 'rate_limit'],
  CALLER_INFLIGHT_LIMIT: ['infrastructure', 'rate_limit'],
  MODEL_UNAVAILABLE: UNAVAILABLE,
  MODEL_BUSY: UNAVAILABLE,
  MODEL_MAINTENANCE: UNAVAILABLE,
  MODEL_STORAGE_UNAVAILABLE: UNAVAILABLE,
  MODEL_INTERNAL: UNAVAILABLE,
  CONVERSATION_CLOSED: UNAVAILABLE,
  CONVERSATION_BUSY: UNAVAILABLE,
};
/** A reason this build does not know goes by its google.rpc.Code. */
const CODES: Readonly<Record<number, Meaning>> = {
  [Code.INVALID_ARGUMENT]: ['content', 'bad_input'],
  [Code.DEADLINE_EXCEEDED]: ['timeout', 'timeout'],
  [Code.PERMISSION_DENIED]: ['configuration', 'not_allowed'],
  [Code.RESOURCE_EXHAUSTED]: ['infrastructure', 'rate_limit'],
  [Code.FAILED_PRECONDITION]: ['configuration', 'not_configured'],
  [Code.UNAUTHENTICATED]: ['configuration', 'auth'],
};

export class AiError extends Error {
  override readonly name = 'AiError';
  readonly kind: FailureKind;
  /** A safe word for a status or a log: `auth`, `quota`, `bad_answer`, ... */
  readonly code: string;
  readonly refusal: Refusal;
  readonly usage: AiUsage | undefined;
  /** The Router's Retry-After, 0 when it gave none. */
  readonly retryAfterMs: number;

  constructor(
    reason: string,
    rpcCode: number,
    more: { kind?: FailureKind; usage?: AiUsage | undefined; retryAfterSeconds?: number; httpStatus?: number } = {},
  ) {
    const [kind, code] = REASONS[reason] ?? CODES[rpcCode] ?? UNAVAILABLE;
    super(code);
    this.kind = more.kind ?? kind;
    this.code = code;
    this.refusal = { reason, rpcCode, ...(more.httpStatus === undefined ? {} : { httpStatus: more.httpStatus }) };
    this.usage = more.usage;
    this.retryAfterMs = Math.max(0, more.retryAfterSeconds ?? 0) * 1000;
  }
}

const MINUTE = 60_000;

/**
 * How long everything waits after the `held`-th infrastructure failure in a row: 5 minutes doubling to an hour, never
 * less than the Router's Retry-After, and an hour for a used-up quota.
 */
export function outageWaitMs(failure: AiError, held: number): number {
  const doubling = Math.min(5 * MINUTE * 2 ** (held - 1), 60 * MINUTE);
  return Math.max(failure.retryAfterMs, doubling, failure.code === 'quota' ? 60 * MINUTE : 0);
}
