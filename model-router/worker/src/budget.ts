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
}

interface DeclaredCaller {
  cap_usd: number;
  inflight: number;
  per_call_usd: number;
  yield_anthropic_usd?: number;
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
  return CALLERS.get(app) ?? { capMicrousd: 0, inflight: 0, perCallMicrousd: 0, yieldAnthropicMicrousd: null };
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
