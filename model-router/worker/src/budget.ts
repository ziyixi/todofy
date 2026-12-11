/**
 * The owner's monthly model budget (budget.json, the one place to change it) and the admission rule of
 * contracts/model-budget-v1: a caller's ordinary call starts only while its recorded estimate for the UTC month is below
 * its cap and fewer than its in-flight limit of its ordinary calls run; a reserved call (a private batch, priced at its
 * most before it is sent) starts only while that estimate plus the reservation stays below the cap. The contract proves
 * each caller then ends the month at or below `cap + inflight × per_call`, and the gate
 * (//model-router:budget_gate_test) proves those bounds add up to at most `total_usd`. Amounts here are micro-dollars.
 */
import declared from './budget.json';
import { PRIVATE_CALLER_APPS } from './catalog.ts';
import { BACKGROUND_CALLERS } from './ops-catalog.ts';

/** A provider whose API spend the Router limits per UTC month. */
export type SpendProvider = 'openai' | 'anthropic' | 'gemini';
export const SPEND_PROVIDERS: readonly SpendProvider[] = ['anthropic', 'openai', 'gemini'];

export interface CallerBudget {
  capMicrousd: number;
  inflight: number;
  perCallMicrousd: number;
  /** The account's recorded Anthropic estimate at which this caller yields to the others, or null. */
  yieldAnthropicMicrousd: number | null;
  /** The instant before which this caller's spend does not count against its cap, or null (the whole month counts). */
  countedFromMs: number | null;
}

interface DeclaredCaller {
  cap_usd: number;
  inflight: number;
  per_call_usd: number;
  yield_anthropic_usd?: number;
  counted_from?: string;
}

const MICRO = 1_000_000;
const micro = (usd: number): number => Math.round(usd * MICRO);

/** Each provider's monthly stop, after which no caller starts a call on it. */
export const PROVIDER_STOP_MICROUSD: Readonly<Record<SpendProvider, number>> = {
  anthropic: micro(declared.providers.anthropic),
  openai: micro(declared.providers.openai),
  gemini: micro(declared.providers.gemini),
};

const CALLERS: ReadonlyMap<string, CallerBudget> = new Map(
  Object.entries(declared.callers as Record<string, DeclaredCaller>).map(([app, caller]) => [
    app,
    {
      capMicrousd: micro(caller.cap_usd),
      inflight: caller.inflight,
      perCallMicrousd: micro(caller.per_call_usd),
      yieldAnthropicMicrousd: caller.yield_anthropic_usd === undefined ? null : micro(caller.yield_anthropic_usd),
      countedFromMs: caller.counted_from === undefined ? null : Date.parse(caller.counted_from),
    },
  ]),
);

/** Every caller the Router admits: the owner's console, the engine's background callers and the private callers. */
export const ROUTER_CALLERS: readonly string[] = [
  ...new Set(['console', ...BACKGROUND_CALLERS, ...PRIVATE_CALLER_APPS]),
];

/** Every caller budget.json declares (exactly ROUTER_CALLERS; test/budget.test.ts checks). */
export const BUDGET_CALLERS: readonly string[] = [...CALLERS.keys()];

/** A caller's budget; a caller budget.json does not name gets nothing, so it never starts a call. */
export function callerBudget(app: string): CallerBudget {
  return (
    CALLERS.get(app) ?? {
      capMicrousd: 0,
      inflight: 0,
      perCallMicrousd: 0,
      yieldAnthropicMicrousd: null,
      countedFromMs: null,
    }
  );
}

/**
 * Where a caller's spend starts counting against its cap in the UTC month of `now`: the month's start, or the caller's
 * `counted_from` when that falls later in the month. The caps took effect on 2026-12-11; spend before then (much of it
 * on OpenAI before the move to Claude) was made under no cap, so it does not use up the December caps of the callers
 * that name the instant. From January on every caller's whole month counts again.
 */
export function capWindowStart(app: string, now: number): number {
  const date = new Date(now);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const from = callerBudget(app).countedFromMs;
  return from !== null && from > month ? from : month;
}

export type Admission = 'admit' | 'CALLER_SPEND_LIMIT' | 'CALLER_INFLIGHT_LIMIT';

/**
 * contracts/model-budget-v1's admission rule. `spent` is the caller's recorded estimate for the month (settled calls and
 * running reservations), `inflight` its ordinary calls running now; `reservation` is a reserved call's most cost, absent
 * for an ordinary call. Spend is checked first, so a caller over its cap hears that rather than a retryable busy.
 */
export function admit(
  cap: number,
  inflightLimit: number,
  spent: number,
  inflight: number,
  reservation?: number,
): Admission {
  if (reservation !== undefined) return spent + reservation < cap ? 'admit' : 'CALLER_SPEND_LIMIT';
  if (!(spent < cap)) return 'CALLER_SPEND_LIMIT';
  return inflight < inflightLimit ? 'admit' : 'CALLER_INFLIGHT_LIMIT';
}

/**
 * contracts/model-budget-v1's premises the Router checks on its own data, since the bound it proves needs them: every
 * settled ordinary call costs at most its caller's `per_call_usd` (`call`), and a private batch settles at or below its
 * reservation (`batch`). engine.ts records each breach when the call or batch settles (migration 0009); the Ops status
 * reports the month's breaches still in force.
 */
export type PremiseKind = 'call' | 'batch';

/** A settled ordinary call's bound when its estimate breaks it, else null. */
export function callOverBound(app: string, costMicrousd: number): number | null {
  const bound = callerBudget(app).perCallMicrousd;
  return costMicrousd > bound ? bound : null;
}

/** A month's recorded breaches of one caller and kind (store.ts premiseBreaches). */
export interface PremiseBreach {
  app: string;
  kind: PremiseKind;
  count: number;
  maxMicrousd: number;
  lastMs: number;
}

/** How long a batch breach stays in force: the reservation's estimate is code, so a fix shows within a week. */
export const BATCH_BREACH_MS = 7 * 86_400_000;

/**
 * The breaches still in force: a call breach while its largest estimate is above the caller's current `per_call_usd`
 * (raising the bound in budget.json, which the gate holds to the total, clears it), a batch breach for a week after the
 * last one. Counts are the recorded calls and batches.
 */
export function premiseReport(breaches: readonly PremiseBreach[], now: number): { calls: number; batches: number } {
  let calls = 0;
  let batches = 0;
  for (const breach of breaches) {
    if (breach.kind === 'call' && breach.maxMicrousd > callerBudget(breach.app).perCallMicrousd) calls += breach.count;
    if (breach.kind === 'batch' && now - breach.lastMs < BATCH_BREACH_MS) batches += breach.count;
  }
  return { calls, batches };
}
