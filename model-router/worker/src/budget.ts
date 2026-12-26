/**
 * The owner's model budget and the admission rule of contracts/model-budget-v1. The budget is counted per cycle: one
 * cycle runs from the day and time budget.json names to the same day and time a month later, as the provider's credit
 * is refilled. A caller's ordinary call starts only while its recorded estimate for the cycle is below its cap and fewer
 * than its in-flight limit of its ordinary calls run; a reserved call (a private batch, priced at its most before it is
 * sent) starts only while that estimate plus the reservation stays below the cap. The contract proves each caller then
 * ends the cycle at or below `cap + inflight × per_call`, and the gate (//model-router:budget_gate_test) proves those
 * bounds add up to at most `total_usd`. A cycle named under `cycles` by the date it starts on replaces the total,
 * provider stops and callers' caps and yield levels it lists for that cycle alone; the gate proves its bounds against
 * its own total too.
 *
 * The amounts and the cycle's start are data, not code: model-router/settings/budget.json is the one place to change
 * them, the Settings workflow writes it into D1 and the Worker reads it from there (settings.ts). What stays in code is
 * the reader below: it refuses a budget above TOTAL_CEILING_USD or whose bounds exceed its own total. The writer
 * (tools/push-settings.ts) runs the same reader first, so this module imports nothing. Amounts here are micro-dollars.
 */

/** A provider whose API spend the Router limits per cycle. */
export type SpendProvider = 'openai' | 'anthropic' | 'gemini';
export const SPEND_PROVIDERS: readonly SpendProvider[] = ['anthropic', 'openai', 'gemini'];

/** The most any cycle's total may be, whatever the settings say; only a release raises it. */
export const TOTAL_CEILING_USD = 150;

export interface CallerBudget {
  capMicrousd: number;
  inflight: number;
  perCallMicrousd: number;
  /** The account's recorded Anthropic estimate at which this caller yields to the others, or null. */
  yieldAnthropicMicrousd: number | null;
  /** The instant before which this caller's spend does not count against its cap, or null (the whole cycle counts). */
  countedFromMs: number | null;
}

/** What holds in one cycle: the owner's total, each provider's stop and each caller's budget. */
interface CycleBudget {
  totalMicrousd: number;
  stops: Readonly<Record<SpendProvider, number>>;
  callers: ReadonlyMap<string, CallerBudget>;
}

/**
 * When a cycle starts: `day` of every month, `timeMs` after midnight on a clock that stays `offsetMs` ahead of UTC all
 * year. The clock is a fixed offset, never a zone with daylight saving time, so each cycle starts at the same UTC time.
 */
interface CycleStart {
  day: number;
  timeMs: number;
  offsetMs: number;
}

/** One cycle: named by the date it starts on (YYYY-MM-DD, on the budget's own clock), from `startMs` until `endMs`. */
export interface Cycle {
  name: string;
  startMs: number;
  endMs: number;
}

/** A budget read from budget.json's shape (parseBudget): the base cycle and the cycles with amounts of their own. */
export interface Budget {
  start: CycleStart;
  base: CycleBudget;
  cycles: ReadonlyMap<string, CycleBudget>;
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

/** Refuses a cycle whose total passes the ceiling, or whose callers' bounds (cap + inflight × per_call) pass it. */
function withinTotal(cycle: Omit<CycleBudget, 'totalMicrousd'>, totalUsd: unknown, where: string): CycleBudget {
  const total = micro(totalUsd, `${where}.total_usd`);
  if (total > TOTAL_CEILING_USD * MICRO) throw new Error(`${where}: above the ceiling`);
  const bounds = [...cycle.callers.values()].reduce(
    (sum, caller) => sum + caller.capMicrousd + caller.inflight * caller.perCallMicrousd,
    0,
  );
  if (bounds > total) throw new Error(`${where}: the callers' bounds exceed the total`);
  return { ...cycle, totalMicrousd: total };
}

/** One cycle's own amounts over the base: what it lists replaces the base for that cycle only. */
function parseCycle(base: CycleBudget, value: unknown, where: string): CycleBudget {
  const own = fields(value, where);
  const providers = fields(own.providers ?? {}, `${where}.providers`);
  const callers = fields(own.callers ?? {}, `${where}.callers`);
  const stop = (name: SpendProvider): number =>
    providers[name] === undefined ? base.stops[name] : micro(providers[name], `${where}.providers.${name}`);
  const cycle = {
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
  return withinTotal(cycle, own.total_usd, where);
}

const HOUR_MS = 3_600_000;
const CLOCK = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** `HH:MM` as milliseconds. */
function clock(value: unknown, where: string): number {
  const [, hours, minutes] = (typeof value === 'string' ? CLOCK.exec(value) : null) ?? [];
  if (hours === undefined || minutes === undefined) throw new Error(`${where}: not HH:MM`);
  return Number(hours) * HOUR_MS + Number(minutes) * 60_000;
}

/**
 * When the cycles start. The day is one every month has. The instant is a whole hour of UTC, since a private caller's
 * calls are recorded per UTC hour (store.ts) and one hour's row belongs to one cycle.
 */
function parseStart(cycle: Fields): CycleStart {
  const { day, utc_offset: offset } = cycle;
  if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 28)
    throw new Error('cycle.day: not a day that every month has');
  const timeMs = clock(cycle.time, 'cycle.time');
  const sign = typeof offset === 'string' ? { '+': 1, '-': -1 }[offset.slice(0, 1)] : undefined;
  if (typeof offset !== 'string' || sign === undefined) throw new Error('cycle.utc_offset: not +HH:MM or -HH:MM');
  const offsetMs = sign * clock(offset.slice(1), 'cycle.utc_offset');
  if ((timeMs - offsetMs) % HOUR_MS !== 0) throw new Error('cycle: does not start on a whole hour of UTC');
  return { day, timeMs, offsetMs };
}

/** A budget of calendar months as it was written before cycles (`total_usd` and `months` at the top). */
function calendarMonths(own: Fields): Fields {
  const months = Object.entries(fields(own.months ?? {}, 'months'));
  return {
    ...own,
    cycle: { total_usd: own.total_usd, day: 1, time: '00:00', utc_offset: '+00:00' },
    cycles: Object.fromEntries(months.map(([month, value]) => [`${month}-01`, value])),
  };
}

/**
 * The budget in budget.json's shape, or an Error naming what is wrong with it. Keys this version does not know are left
 * alone, since the settings may be written before the Worker that reads them is released; a caller they do not name gets
 * nothing.
 */
export function parseBudget(value: unknown): Budget {
  const given = fields(value, 'budget');
  const own = given.cycle === undefined ? calendarMonths(given) : given;
  const cycle = fields(own.cycle, 'cycle');
  const start = parseStart(cycle);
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
  const base = withinTotal(declared, cycle.total_usd, 'cycle');
  const cycles = Object.entries(fields(own.cycles ?? {}, 'cycles')).map(([name, amounts]): [string, CycleBudget] => {
    // A date no cycle starts on would never apply, and nothing else would say so.
    const date = Date.parse(`${name}T00:00:00Z`);
    if (Number.isNaN(date) || cycleAt(start, date + start.timeMs - start.offsetMs).name !== name)
      throw new Error(`cycles.${name}: no cycle starts on that date`);
    return [name, parseCycle(base, amounts, name)];
  });
  return { start, base, cycles: new Map(cycles) };
}

function cycleAt(start: CycleStart, now: number): Cycle {
  const local = new Date(now + start.offsetMs);
  const startIn = (month: number): number =>
    Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + month, start.day) + start.timeMs;
  const month = startIn(0) > local.getTime() ? -1 : 0;
  return {
    name: new Date(startIn(month)).toISOString().slice(0, 10),
    startMs: startIn(month) - start.offsetMs,
    endMs: startIn(month + 1) - start.offsetMs,
  };
}

/** The budget's cycle that `now` falls in. */
export function budgetCycle(budget: Budget, now: number): Cycle {
  return cycleAt(budget.start, now);
}

function cycleBudget(budget: Budget, now: number): CycleBudget {
  return budget.cycles.get(budgetCycle(budget, now).name) ?? budget.base;
}

/** The owner's total for the cycle of `now`, over every caller. */
export function cycleTotal(budget: Budget, now: number): number {
  return cycleBudget(budget, now).totalMicrousd;
}

/** A provider's stop for the cycle of `now`, after which no caller starts a call on it. */
export function providerStop(budget: Budget, provider: SpendProvider, now: number): number {
  return cycleBudget(budget, now).stops[provider];
}

/** Every caller the budget names (exactly catalog.ts ROUTER_CALLERS; test/settings.test.ts checks the committed one). */
export function budgetCallers(budget: Budget): readonly string[] {
  return [...budget.base.callers.keys()];
}

/** A caller's budget for the cycle of `now`; one the budget does not name gets nothing, so it never starts a call. */
export function callerBudget(budget: Budget, app: string, now: number): CallerBudget {
  return cycleBudget(budget, now).callers.get(app) ?? NOTHING;
}

/**
 * Where a caller's spend starts counting against its cap in `cycle`: the cycle's start, or the caller's `counted_from`
 * when that falls later. Only a budget of calendar months names that instant (calendarMonths).
 */
export function capWindowStart(budget: Budget, app: string, cycle: Cycle): number {
  return Math.max(cycle.startMs, callerBudget(budget, app, cycle.startMs).countedFromMs ?? 0);
}

export type Admission = 'admit' | 'CALLER_SPEND_LIMIT' | 'CALLER_INFLIGHT_LIMIT';

/**
 * contracts/model-budget-v1's admission rule. `spent` is the caller's recorded estimate for the cycle (settled calls and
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
 * reports the cycle's breaches still in force.
 */
export type PremiseKind = 'call' | 'batch';

/** A settled ordinary call's bound when its estimate breaks it, else null. */
export function callOverBound(budget: Budget, app: string, costMicrousd: number, now: number): number | null {
  const bound = callerBudget(budget, app, now).perCallMicrousd;
  return costMicrousd > bound ? bound : null;
}

/** A cycle's recorded breaches of one caller and kind (store.ts premiseBreaches). */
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
