/**
 * The owner's monthly model budget and the admission rule of contracts/model-budget-v1: a caller's ordinary call starts
 * only while its recorded estimate for the UTC month is below its cap and fewer than its in-flight limit of its ordinary
 * calls run; a reserved call (a private batch, priced at its most before it is sent) starts only while that estimate
 * plus the reservation stays below the cap. The contract proves each caller then ends the month at or below
 * `cap + inflight × per_call`, and the gate (//model-router:budget_gate_test) proves those bounds add up to at most
 * `total_usd`. A UTC month named under `months` (YYYY-MM) replaces the total, provider stops and callers' caps and yield
 * levels it lists for that month alone; the gate proves its bounds against its own total too.
 *
 * The amounts are data, not code: model-router/settings/budget.json is the one place to change them, the Settings
 * workflow writes it into D1 and the Worker reads it from there (settings.ts). What stays in code is the reader below:
 * it refuses a budget above TOTAL_CEILING_USD or whose bounds exceed its own total. The writer (tools/push-settings.ts)
 * runs the same reader first, so this module imports nothing. Amounts here are micro-dollars.
 */

/** A provider whose API spend the Router limits per UTC month. */
export type SpendProvider = 'openai' | 'anthropic' | 'gemini';
export const SPEND_PROVIDERS: readonly SpendProvider[] = ['anthropic', 'openai', 'gemini'];

/** The most any month's total may be, whatever the settings say; only a release raises it. */
export const TOTAL_CEILING_USD = 150;

export interface CallerBudget {
  capMicrousd: number;
  inflight: number;
  perCallMicrousd: number;
  /** The account's recorded Anthropic estimate at which this caller yields to the others, or null. */
  yieldAnthropicMicrousd: number | null;
  /** The instant before which this caller's spend does not count against its cap, or null (the whole month counts). */
  countedFromMs: number | null;
}

/** What holds in one UTC month: the owner's total, each provider's stop and each caller's budget. */
interface MonthBudget {
  totalMicrousd: number;
  stops: Readonly<Record<SpendProvider, number>>;
  callers: ReadonlyMap<string, CallerBudget>;
}

/** A budget read from budget.json's shape (parseBudget): the base month and the months with amounts of their own. */
export interface Budget {
  base: MonthBudget;
  months: ReadonlyMap<string, MonthBudget>;
}

const MICRO = 1_000_000;
const NOTHING: CallerBudget = {
  capMicrousd: 0,
  inflight: 0,
  perCallMicrousd: 0,
  yieldAnthropicMicrousd: null,
  countedFromMs: null,
};

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, where: string): Fields {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${where}: not an object`);
  return value as Fields;
}

function micro(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`${where}: not an amount`);
  return Math.round(value * MICRO);
}

function parseCaller(value: unknown, where: string): CallerBudget {
  const own = fields(value, where);
  const { inflight, counted_from: from } = own;
  if (typeof inflight !== 'number' || !Number.isInteger(inflight) || inflight < 0)
    throw new Error(`${where}.inflight: not a count`);
  const countedFromMs = from === undefined ? null : typeof from === 'string' ? Date.parse(from) : Number.NaN;
  if (Number.isNaN(countedFromMs)) throw new Error(`${where}.counted_from: not an instant`);
  return {
    capMicrousd: micro(own.cap_usd, `${where}.cap_usd`),
    inflight,
    perCallMicrousd: micro(own.per_call_usd, `${where}.per_call_usd`),
    yieldAnthropicMicrousd:
      own.yield_anthropic_usd === undefined ? null : micro(own.yield_anthropic_usd, `${where}.yield_anthropic_usd`),
    countedFromMs,
  };
}

/** Refuses a month whose total passes the ceiling, or whose callers' bounds (cap + inflight × per_call) pass it. */
function withinTotal(month: Omit<MonthBudget, 'totalMicrousd'>, totalUsd: unknown, where: string): MonthBudget {
  const total = micro(totalUsd, `${where}.total_usd`);
  if (total > TOTAL_CEILING_USD * MICRO) throw new Error(`${where}: above the ceiling`);
  const bounds = [...month.callers.values()].reduce(
    (sum, caller) => sum + caller.capMicrousd + caller.inflight * caller.perCallMicrousd,
    0,
  );
  if (bounds > total) throw new Error(`${where}: the callers' bounds exceed the total`);
  return { ...month, totalMicrousd: total };
}

/** One month's own amounts over the base: what it lists replaces the base for that month only. */
function parseMonth(base: MonthBudget, value: unknown, where: string): MonthBudget {
  const own = fields(value, where);
  const providers = fields(own.providers ?? {}, `${where}.providers`);
  const callers = fields(own.callers ?? {}, `${where}.callers`);
  const stop = (name: SpendProvider): number =>
    providers[name] === undefined ? base.stops[name] : micro(providers[name], `${where}.providers.${name}`);
  const month = {
    stops: { anthropic: stop('anthropic'), openai: stop('openai'), gemini: stop('gemini') },
    callers: new Map(
      [...base.callers].map(([app, caller]): [string, CallerBudget] => {
        if (callers[app] === undefined) return [app, caller];
        const at = `${where}.callers.${app}`;
        const { cap_usd: cap, yield_anthropic_usd: level } = fields(callers[app], at);
        return [
          app,
          {
            ...caller,
            ...(cap === undefined ? {} : { capMicrousd: micro(cap, `${at}.cap_usd`) }),
            ...(level === undefined ? {} : { yieldAnthropicMicrousd: micro(level, `${at}.yield_anthropic_usd`) }),
          },
        ];
      }),
    ),
  };
  return withinTotal(month, own.total_usd, where);
}

/**
 * The budget in budget.json's shape, or an Error naming what is wrong with it. Keys this version does not know are left
 * alone, since the settings may be written before the Worker that reads them is released; a caller they do not name gets
 * nothing.
 */
export function parseBudget(value: unknown): Budget {
  const own = fields(value, 'budget');
  const providers = fields(own.providers, 'providers');
  const declared = {
    stops: {
      anthropic: micro(providers.anthropic, 'providers.anthropic'),
      openai: micro(providers.openai, 'providers.openai'),
      gemini: micro(providers.gemini, 'providers.gemini'),
    },
    callers: new Map(
      Object.entries(fields(own.callers, 'callers')).map(([app, caller]) => [app, parseCaller(caller, app)]),
    ),
  };
  const base = withinTotal(declared, own.total_usd, 'budget');
  return {
    base,
    months: new Map(
      Object.entries(fields(own.months ?? {}, 'months')).map(([name, month]) => [name, parseMonth(base, month, name)]),
    ),
  };
}

/** The UTC month of `now` as the budget's `months` names it (YYYY-MM). */
export function budgetMonth(now: number): string {
  return new Date(now).toISOString().slice(0, 7);
}

function monthBudget(budget: Budget, now: number): MonthBudget {
  return budget.months.get(budgetMonth(now)) ?? budget.base;
}

/** The owner's total for the UTC month of `now`, over every caller. */
export function monthTotal(budget: Budget, now: number): number {
  return monthBudget(budget, now).totalMicrousd;
}

/** A provider's stop for the UTC month of `now`, after which no caller starts a call on it. */
export function providerStop(budget: Budget, provider: SpendProvider, now: number): number {
  return monthBudget(budget, now).stops[provider];
}

/** Every caller the budget names (exactly catalog.ts ROUTER_CALLERS; test/settings.test.ts checks the committed one). */
export function budgetCallers(budget: Budget): readonly string[] {
  return [...budget.base.callers.keys()];
}

/** A caller's budget for the UTC month of `now`; one the budget does not name gets nothing, so it never starts a call. */
export function callerBudget(budget: Budget, app: string, now: number): CallerBudget {
  return monthBudget(budget, now).callers.get(app) ?? NOTHING;
}

/**
 * Where a caller's spend starts counting against its cap in the UTC month of `now`: the month's start, or the caller's
 * `counted_from` when that falls later in the month. The caps took effect on 2026-12-11; spend before then (much of it
 * on OpenAI before the move to Claude) was made under no cap, so it does not use up the December caps of the callers
 * that name the instant. From January on every caller's whole month counts again.
 */
export function capWindowStart(budget: Budget, app: string, now: number): number {
  const date = new Date(now);
  const month = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  const from = callerBudget(budget, app, now).countedFromMs;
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
export function callOverBound(budget: Budget, app: string, costMicrousd: number, now: number): number | null {
  const bound = callerBudget(budget, app, now).perCallMicrousd;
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
export function premiseReport(
  budget: Budget,
  breaches: readonly PremiseBreach[],
  now: number,
): { calls: number; batches: number } {
  let calls = 0;
  let batches = 0;
  for (const breach of breaches) {
    if (breach.kind === 'call' && breach.maxMicrousd > callerBudget(budget, breach.app, now).perCallMicrousd)
      calls += breach.count;
    if (breach.kind === 'batch' && now - breach.lastMs < BATCH_BREACH_MS) batches += breach.count;
  }
  return { calls, batches };
}
