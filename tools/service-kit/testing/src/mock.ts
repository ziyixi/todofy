/**
 * Expectations on mocked calls, after gMock: `expectCall(method, matcher).times(n).willOnce(a).willRepeatedly(b)` and
 * `onCall(method).willByDefault(a)`. The newest matching expectation answers. A call nothing expects, more calls than
 * `times` allows and an expectation left unmet when the test ends all fail the test.
 */
import { replyError, type Action } from './actions.ts';

/** One call the service made. */
export interface Call<I> {
  readonly input: I;
  /** performance.now() when it arrived. */
  readonly at: number;
  /** The request's headers, over HTTP. */
  readonly headers: Headers;
  /** Milliseconds until the caller gave up; undefined while it waits or once it was answered. */
  abandonedAfterMs: number | undefined;
}

export type Matcher<I> = DeepPartial<I> | ((input: I) => boolean);

type DeepPartial<T> = T extends string | number | boolean | bigint | null | undefined
  ? T | RegExp
  : { readonly [K in keyof T]?: DeepPartial<T[K]> };

function describe(value: unknown): string {
  const text = JSON.stringify(value, (_key, item: unknown) =>
    typeof item === 'bigint' || item instanceof RegExp || typeof item === 'function' ? String(item) : item,
  );
  return text === undefined ? String(value) : text.length > 300 ? `${text.slice(0, 300)}…` : text;
}

/** Whether `value` holds everything `pattern` names (a RegExp tests a string; a function decides itself). */
export function matches(value: unknown, pattern: unknown): boolean {
  if (typeof pattern === 'function') return (pattern as (input: unknown) => boolean)(value);
  if (pattern instanceof RegExp) return typeof value === 'string' && pattern.test(value);
  if (typeof pattern !== 'object' || pattern === null) return Object.is(value, pattern);
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(pattern) && (!Array.isArray(value) || value.length !== pattern.length)) return false;
  return Object.entries(pattern).every(([key, item]) => matches((value as Record<string, unknown>)[key], item));
}

/** How often a call may happen: gMock's cardinality. */
export interface Times {
  readonly least: number;
  readonly most: number;
}
export const atLeast = (least: number): Times => ({ least, most: Infinity });
export const atMost = (most: number): Times => ({ least: 0, most });
export const between = (least: number, most: number): Times => ({ least, most });

function describeTimes({ least, most }: Times): string {
  if (most === Infinity) return `at least ${String(least)} time(s)`;
  if (least === most) return least === 0 ? 'never' : `${String(least)} time(s)`;
  return `${String(least)} to ${String(most)} times`;
}

export class Expectation<I, O> {
  readonly #method: MockMethod<I, O>;
  readonly #matcher: Matcher<I> | undefined;
  readonly #once: Action<I, O>[] = [];
  #repeated: Action<I, O> | undefined;
  #times: Times | undefined;
  #calls = 0;

  constructor(method: MockMethod<I, O>, matcher: Matcher<I> | undefined) {
    this.#method = method;
    this.#matcher = matcher;
  }

  /** How often the call must happen; without it, as often as `willOnce` was given (once without any action). */
  times(count: number | Times): this {
    this.#times = typeof count === 'number' ? { least: count, most: count } : count;
    return this;
  }

  /** What the next call not yet spoken for does. */
  willOnce(action: Action<I, O>): this {
    this.#once.push(action);
    return this;
  }

  /** What every later call does. */
  willRepeatedly(action: Action<I, O>): this {
    this.#repeated = action;
    return this;
  }

  get calls(): number {
    return this.#calls;
  }

  /** An expectation without `times` retires once its `willOnce` actions are used up (gMock's RetiresOnSaturation). */
  accepts(input: I): boolean {
    const retired = this.#times === undefined && this.#calls >= this.#allowed().most;
    return !retired && (this.#matcher === undefined || matches(input, this.#matcher));
  }

  /** Counts a call and answers its action, or a problem when the call is one too many. */
  take(): Action<I, O> | { readonly problem: string } {
    this.#calls += 1;
    const allowed = this.#allowed();
    if (this.#calls > allowed.most)
      return {
        problem: `${this.#label()} was called ${String(this.#calls)} times, expected ${describeTimes(allowed)}`,
      };
    return (
      this.#once[this.#calls - 1] ??
      this.#repeated ??
      this.#method.fallback ??
      ({ do: 'reply', value: {} as O } satisfies Action<I, O>)
    );
  }

  /** What is wrong with the count once the test is over. */
  problem(): string | undefined {
    const allowed = this.#allowed();
    if (this.#calls >= allowed.least) return undefined;
    return `${this.#label()} was called ${String(this.#calls)} time(s), expected ${describeTimes(allowed)}`;
  }

  #allowed(): Times {
    if (this.#times !== undefined) return this.#times;
    if (this.#repeated !== undefined) return atLeast(this.#once.length);
    const count = Math.max(this.#once.length, 1);
    return { least: count, most: count };
  }

  #label(): string {
    return this.#matcher === undefined ? this.#method.name : `${this.#method.name} with ${describe(this.#matcher)}`;
  }
}

/** The action with every `act` in it decided. */
function decided<I, O>(action: Action<I, O>, input: I): Action<I, O> {
  if (action.do === 'act') return decided(action.decide(input), input);
  if (!('then' in action) || action.then === undefined) return action;
  return { ...action, then: decided(action.then, input) };
}

/** One mocked method: a proto rpc, an HTTP route or an operation of a binding. */
export class MockMethod<I, O> {
  readonly name: string;
  /** Every call, in order. */
  readonly calls: Call<I>[] = [];
  /** `onCall(...).willByDefault(...)`. */
  fallback: Action<I, O> | undefined;
  readonly #mocks: Mocks;
  readonly #expectations: Expectation<I, O>[] = [];

  constructor(name: string, mocks: Mocks) {
    this.name = name;
    this.#mocks = mocks;
    mocks.add(this);
  }

  expect(matcher: Matcher<I> | undefined): Expectation<I, O> {
    const expectation = new Expectation(this, matcher);
    this.#expectations.unshift(expectation);
    return expectation;
  }

  /** Records a call and decides what it gets. */
  receive(call: Call<I>): Action<I, O> {
    this.calls.push(call);
    this.#mocks.arrived();
    const expectation = this.#expectations.find((item) => item.accepts(call.input));
    const action = expectation?.take() ?? this.fallback;
    if (action !== undefined && 'do' in action) return decided(action, call.input);
    this.#mocks.fail(
      action === undefined ? `unexpected call: ${this.name} with ${describe(call.input)}` : action.problem,
    );
    return replyError('UNIMPLEMENTED', 'UNEXPECTED_CALL', 'the test does not expect this call');
  }

  /** Resolves once the method was called `count` times in all. */
  async called(count = 1, withinMs = 20_000): Promise<Call<I>> {
    await this.#mocks.until(
      () => this.calls.length >= count,
      withinMs,
      () => {
        return `${this.name} was called ${String(this.calls.length)} time(s) in ${String(withinMs)} ms, waited for ${String(count)}`;
      },
    );
    return this.calls[count - 1] as Call<I>;
  }

  /** Resolves with how long the service waited once it gave up on `count` calls (a black hole's, a slow one's). */
  async abandoned(count = 1, withinMs = 20_000): Promise<number> {
    const left = (): Call<I>[] => this.calls.filter((call) => call.abandonedAfterMs !== undefined);
    await this.#mocks.until(
      () => left().length >= count,
      withinMs,
      () => `the service gave up on ${String(left().length)} call(s) of ${this.name}, expected ${String(count)}`,
    );
    return left()[count - 1]?.abandonedAfterMs ?? 0;
  }

  problems(): string[] {
    return this.#expectations.flatMap((item) => item.problem() ?? []);
  }
}

/** Every mocked method of one test, and what went wrong with them. */
export class Mocks {
  readonly #methods: { problems(): string[] }[] = [];
  readonly #failures: string[] = [];
  #waiting: (() => void)[] = [];
  /** The calls the test leaves waiting on purpose, by the id a Worker's shim gave them. */
  readonly held = new Set<string>();

  add(method: { problems(): string[] }): void {
    this.#methods.push(method);
  }

  fail(problem: string): void {
    this.#failures.push(problem);
  }

  arrived(): void {
    const waiting = this.#waiting;
    this.#waiting = [];
    for (const wake of waiting) wake();
  }

  async until(done: () => boolean, withinMs: number, problem: () => string): Promise<void> {
    const end = performance.now() + withinMs;
    while (!done()) {
      const left = end - performance.now();
      if (left <= 0) throw new Error(problem());
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const timer = setTimeout(resolve, left, undefined);
      this.#waiting.push(() => {
        resolve(undefined);
      });
      await promise;
      clearTimeout(timer);
    }
  }

  /** gMock's verification at the end of a test: throws with every unmet or broken expectation. */
  verify(): void {
    const problems = [...this.#failures, ...this.#methods.flatMap((method) => method.problems())];
    if (problems.length > 0) throw new Error(`mock expectations failed:\n  - ${problems.join('\n  - ')}`);
  }
}

/** Expects the service to call `method` (with an input that holds everything `matcher` names). */
export function expectCall<I, O>(method: MockMethod<I, O>, matcher?: Matcher<I>): Expectation<I, O> {
  return method.expect(matcher);
}

/** What `method` does when no expectation takes the call; such calls may happen any number of times. */
export function onCall<I, O>(method: MockMethod<I, O>): { willByDefault(action: Action<I, O>): void } {
  return {
    willByDefault(action) {
      method.fallback = action;
    },
  };
}
