/**
 * What ApiState decides about a program's call before the app hears of it, and what it keeps of the answer
 * (../../docs/design.md "One call"). Synchronous: between one program's calls there is no gap a second one fits in.
 */
import { constantTimeEqual } from '@ziyixi/edge-auth';
import { Effect } from '@ziyixi/proto/common/effect/v1/effect_pb';
import { methodNamed, type Found } from './catalog.ts';
import { refusalOf, type StoredGrant } from './grants.ts';
import type { Caller } from './keys.ts';
import { CHANGES_PER_MINUTE, RATE_WINDOW_MS, READS_PER_MINUTE } from './limits.ts';
import type { Reason } from './reasons.ts';
import type { AnswerRow, Program, Store } from './store.ts';

/** A call as it comes. */
export interface AskedCall {
  readonly caller: Caller;
  /** The method's name with its app's (catalog.ts `nameOf`). */
  readonly method: string;
  /** The program's own number of a call that changes something, and what the call is; null for one that reads. */
  readonly numbered: { readonly key: string; readonly fingerprint: string } | null;
}

export type KeptAnswer = Pick<AnswerRow, 'status' | 'type' | 'body'>;

export interface Refused {
  readonly refused: Reason;
  /** When to ask again, for RATE_LIMITED. */
  readonly retryAfterSeconds?: number;
}

/** What happens with a call: it is refused, answered as the last time, or made and then settled under its number. */
export type Admission = Refused | { readonly replay: KeptAnswer } | { readonly call: number };

/** How a call ended. */
export interface Settlement {
  readonly call: number;
  readonly status: number;
  readonly durationMs: number;
  /** Of a call that changes something: its answer to keep, or `again` when nothing says it was done or it may be repeated. */
  readonly answer?: KeptAnswer | 'again' | undefined;
}

interface Window {
  readonly from: number;
  reads: number;
  changes: number;
  told: boolean;
}

export class Ledger {
  private readonly store: Store;
  /** Each program's calls in the current minute. A new object starts at zero, which gives a program one more minute. */
  private readonly windows = new Map<string, Window>();

  constructor(store: Store) {
    this.store = store;
  }

  /** The program a key is of, unless it is stopped. */
  private callerOf({ id, digest }: Caller): Program | null {
    const program = this.store.program(id);
    if (program === undefined || !constantTimeEqual(program.digest, digest)) return null;
    return program.stopped ? null : program;
  }

  /** What the program may do; null for no program. */
  grantOf(caller: Caller): StoredGrant | null {
    return this.callerOf(caller)?.granted ?? null;
  }

  private windowOf(program: string, now: number): Window {
    const from = now - (now % RATE_WINDOW_MS);
    const current = this.windows.get(program);
    if (current?.from === from) return current;
    const window = { from, reads: 0, changes: 0, told: false };
    this.windows.set(program, window);
    return window;
  }

  /** Counts a call; the refusal of one too many, of which only the minute's first is noted. */
  private limited(program: string, { method }: Found, now: number): (Refused & { readonly first: boolean }) | null {
    const window = this.windowOf(program, now);
    const reads = method.effect === Effect.READ;
    const count = reads ? (window.reads += 1) : (window.changes += 1);
    if (count <= (reads ? READS_PER_MINUTE : CHANGES_PER_MINUTE)) return null;
    const first = !window.told;
    window.told = true;
    const retryAfterSeconds = Math.ceil((window.from + RATE_WINDOW_MS - now) / 1000);
    return { refused: 'RATE_LIMITED', retryAfterSeconds, first };
  }

  /** What is known of a call that came before under the same number; null when this one is to be made. */
  private earlier(program: string, found: Found, call: AskedCall, now: number): Admission | null {
    if (call.numbered === null)
      return found.method.effect === Effect.READ ? null : { refused: 'IDEMPOTENCY_KEY_REQUIRED' };
    const { key, fingerprint } = call.numbered;
    const kept = this.store.answer(program, key, now);
    if (kept === undefined) return null;
    if (kept.fingerprint !== fingerprint) return { refused: 'IDEMPOTENCY_KEY_REUSED' };
    if (kept.status !== 0) return { replay: { status: kept.status, type: kept.type, body: kept.body } };
    // It runs, or nobody heard how it ended. The app itself tells a repeated call from a new one, if it can at all.
    return found.method.repeatable ? null : { refused: 'ANSWER_UNKNOWN' };
  }

  admit(call: AskedCall, now: number): Admission {
    const program = this.callerOf(call.caller);
    const found = methodNamed(call.method);
    if (program === null) return { refused: 'UNAUTHORIZED' };
    if (found === undefined) return { refused: 'NOT_FOUND' };
    const noted = { program: program.id, method: call.method, at: now };
    const limited = this.limited(program.id, found, now);
    if (limited !== null) {
      const { first, ...refused } = limited;
      if (first) this.store.addCall({ ...noted, refusal: refused.refused });
      return refused;
    }
    const closed = refusalOf(program.granted, found);
    const known = closed === null ? this.earlier(program.id, found, call, now) : { refused: closed };
    if (known !== null && 'refused' in known) this.store.addCall({ ...noted, refusal: known.refused });
    if (known !== null && 'replay' in known) this.store.addCall({ ...noted, status: known.replay.status, replayed: 1 });
    if (known !== null) return known;
    const id = this.store.addCall(noted);
    if (call.numbered !== null) {
      const { key, fingerprint } = call.numbered;
      this.store.expectAnswer(program.id, key, { call: id, fingerprint, at: now });
    }
    return { call: id };
  }

  settle({ call, status, durationMs, answer }: Settlement): void {
    this.store.endCall(call, status, durationMs);
    if (answer === 'again') this.store.forgetAnswer(call);
    else if (answer !== undefined) this.store.keepAnswer(call, answer);
  }
}
