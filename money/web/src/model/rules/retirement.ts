/**
 * Rule 7: what the employer paid straight into a 401(k), read from the account's balance.
 * - Payroll is the only source of a 401(k), so a deposit comes with a payday. Around each payday the middle balance of
 *   the days before is compared with that of the days after, with the price moves taken off (market.ts). A price rise is
 *   never a deposit.
 * - A regular deposit repeats: it counts when the paydays around it show one too, and when it stands out from how far
 *   the yardstick misses. A single step counts when it is far beyond what prices do: a bonus put in whole, which may
 *   never show as a payday in the bank.
 * - Where the account has its own rows for what was paid in (investments.ts), those count and nothing is estimated.
 * - Units say no more than the balance does: funds reinvest dividends, an exchange settles over days, and a brokerage
 *   window is given in dollars. So holdings only give the prices, best of all the account's own fund.
 * - A lump that left another account of the owner's in the two months before is a rollover, not pay.
 * - Money for a Roth IRA leaves one of the owner's own accounts, so the bank's row is the deposit (balance-transfers.ts)
 *   and nothing is estimated here.
 */
import { addDays, monthOf } from '../months.ts';
import { lastingStep, securityPrices, yardsticksFor, type DayWindow, type Yardstick } from './market.ts';
import {
  accountKey,
  daysBetween,
  deltaId,
  deltasOf,
  EXACT_RETIREMENT_INCOME_NAME,
  groupBalances,
  INCOME,
  normalizeMerchant,
  RETIREMENT_INCOME_NAME,
  SPENDING,
  steadyBalances,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const MIN_PAYROLL_CENTS = 50_000;
const PAYROLL_WORDS = /\b(?:payroll|salary|paycheck|direct\s*dep(?:osit)?|employer|wages?)\b|工资|薪资|薪水|发薪/i;
const NON_PAYROLL_WORDS =
  /\b(?:interest|dividend|refund|tax\s*ref|irs|reimburs|cd\s*matur)\b|利息|分红|退税|报销|定存/i;

/** A deposit shows in the balance on the payday or up to this many days later. */
const ARRIVAL_DAYS = 3;
/** The days on each side of a payday whose balances are compared. */
const BEFORE_DAYS = 6;
const AFTER_DAYS = 8;
/** Paydays closer together than this are one: a correction paid out beside the salary. */
const MIN_DAYS_APART = 5;
/** The paydays on each side whose middle step is the usual one. */
const NEIGHBOURS = 2;
const MIN_REGULAR_CENTS = 30_000;
const MIN_REGULAR_SHARE = 0.004;
/** How far below the usual one a regular deposit may be measured. */
const LEAST_OF_USUAL = 0.25;
/** What a yardstick misses adds up over the days between the two windows' middles, about eight of them. */
const DRIFT_DAYS = 8;
const CLEAR_OF_MISS = 2;
/** Without a security's price the market's own drift, which has one direction for weeks, is in every step. */
const CLEAR_OF_MARKET = 6;
const MIN_LUMP_CENTS = 500_000;
const MIN_LUMP_SHARE = 0.1;
/** Accounts whose money may be rolled over into a 401(k). */
const ROLLOVER_KINDS = new Set<BalanceKind | undefined>(['retirement_401k', 'investment']);
const ROLLOVER_DAYS = 60;
const ROLLOVER_TOLERANCE = 0.1;
const ROLLOVER_LEAST_SHARE = 0.5;
/** The most that law lets into one person's 401(k) in a year, employer's part included (2026: $72,000). */
const MAX_YEAR_CENTS = 7_200_000;

function isNonPayrollIncome(entry: ClassifiedEntry): boolean {
  return [entry.merchant, entry.category, entry.parentCategory].some((text) => NON_PAYROLL_WORDS.test(text));
}

function isPayrollNamed(entry: ClassifiedEntry): boolean {
  return [entry.merchant, entry.category, entry.parentCategory].some((text) => PAYROLL_WORDS.test(text));
}

/** The days a salary arrived: rows named payroll, or without any of those, an income that comes month after month. */
export function findPaydays(entries: readonly ClassifiedEntry[]): string[] {
  const candidates = entries.filter(
    (entry) =>
      !entry.excluded &&
      entry.kind === INCOME &&
      entry.amountCents < 0 &&
      entry.estimated !== true &&
      entry.synthetic !== true &&
      entry.rule === undefined &&
      !isNonPayrollIncome(entry),
  );
  const named = candidates.filter(isPayrollNamed);
  if (named.length > 0) return [...new Set(named.map(({ day }) => day))].sort();
  const large = candidates.filter(({ amountCents }) => -amountCents >= MIN_PAYROLL_CENTS);
  const months = new Map<string, Set<number>>();
  for (const { merchant, day } of large) {
    const key = normalizeMerchant(merchant);
    if (key !== '') months.set(key, (months.get(key) ?? new Set<number>()).add(monthOf(day)));
  }
  const recurring = large.filter(({ merchant }) => (months.get(normalizeMerchant(merchant))?.size ?? 0) >= 2);
  return [...new Set(recurring.map(({ day }) => day))].sort();
}

/** Steps up too large for any price, on days that no payday explains. */
function lumpDays(deltas: readonly BalanceDelta[], paydays: readonly string[]): string[] {
  return deltas
    .filter(
      ({ deltaCents, prevCents, toDay }) =>
        prevCents > 0 &&
        deltaCents >= Math.max(MIN_LUMP_CENTS, prevCents * MIN_LUMP_SHARE) &&
        !paydays.some((payday) => payday <= toDay && daysBetween(payday, toDay) <= ARRIVAL_DAYS),
    )
    .map(({ toDay }) => toDay);
}

function apart(days: readonly string[]): string[] {
  const kept: string[] = [];
  for (const day of [...new Set(days)].sort()) {
    const last = kept.at(-1);
    if (last === undefined || daysBetween(last, day) >= MIN_DAYS_APART) kept.push(day);
  }
  return kept;
}

interface Step {
  readonly day: string;
  readonly cents: number;
  readonly balanceCents: number;
  /** What the yardstick of this step may miss, in cents: less than this may be a price move. */
  readonly doubtCents: number;
}

/**
 * The change around each day, or null where the balances or prices do not say, and where something that another rule
 * counted moved the same days.
 */
function stepsAt(
  days: readonly string[],
  points: readonly BalancePoint[],
  yardsticks: readonly Yardstick[],
  countedDays: readonly string[],
): (Step | null)[] {
  return days.map((day, index) => {
    const [previous, next] = [days[index - 1], days[index + 1]];
    const [early, late] = [addDays(day, -BEFORE_DAYS), addDays(day, AFTER_DAYS)];
    const settled = previous === undefined ? early : addDays(previous, ARRIVAL_DAYS);
    const before: DayWindow = { from: settled > early ? settled : early, to: addDays(day, -1) };
    const end = next === undefined ? late : addDays(next, -1);
    const after: DayWindow = { from: addDays(day, ARRIVAL_DAYS), to: end < late ? end : late };
    if (countedDays.some((each) => each > before.from && each <= after.to)) return null;
    const balanceCents = points.findLast((point) => point.day < day)?.balanceCents;
    if (balanceCents === undefined) return null;
    for (const yardstick of yardsticks) {
      const cents = lastingStep(points, yardstick.prices, before, after);
      if (cents !== null) return { day, cents, balanceCents, doubtCents: doubtShare(yardstick) * balanceCents };
    }
    return null;
  });
}

/** The share of the balance below which a step may be the yardstick's miss. */
function doubtShare({ miss, follows }: Yardstick): number {
  return (follows ? CLEAR_OF_MISS : CLEAR_OF_MARKET) * miss * Math.sqrt(DRIFT_DAYS);
}

/** The middle step of the paydays nearest to `index`; of an even number the lower one, as a doubt is no deposit. */
function usualStep(steps: readonly (Step | null)[], index: number): number | null {
  const first = Math.max(0, Math.min(index - NEIGHBOURS, steps.length - 2 * NEIGHBOURS - 1));
  const around = steps.slice(first, first + 2 * NEIGHBOURS + 1).filter((step) => step !== null);
  const sorted = around.map(({ cents }) => cents).sort((a, b) => a - b);
  return sorted.length < 2 ? null : (sorted[Math.floor((sorted.length - 1) / 2)] ?? null);
}

/** What was put in on one of the days, 0 for nothing. */
function depositAt(steps: readonly (Step | null)[], index: number): number {
  const own = steps[index];
  if (own === null || own === undefined) return 0;
  const doubt = own.doubtCents;
  if (own.cents >= Math.max(MIN_LUMP_CENTS, own.balanceCents * MIN_LUMP_SHARE, doubt)) return own.cents;
  const usual = usualStep(steps, index);
  const least = Math.max(MIN_REGULAR_CENTS, own.balanceCents * MIN_REGULAR_SHARE, doubt / 2);
  if (usual === null || usual < least || own.cents < usual * LEAST_OF_USUAL) return 0;
  // A difference that the yardstick cannot tell from a price move is not one: the usual amount is the better guess.
  return Math.abs(own.cents - usual) <= doubt ? usual : own.cents;
}

interface Deposit {
  readonly day: string;
  readonly cents: number;
}

/** The deposits of one account, never more in a year than law allows: what goes beyond is no payroll money. */
function depositsOf(steps: readonly (Step | null)[]): Deposit[] {
  const inYear = new Map<string, number>();
  return steps.flatMap((step, index) => {
    const cents = depositAt(steps, index);
    if (step === null || cents <= 0) return [];
    const year = step.day.slice(0, 4);
    const sum = (inYear.get(year) ?? 0) + cents;
    if (sum > MAX_YEAR_CENTS) return [];
    inYear.set(year, sum);
    return [{ day: step.day, cents }];
  });
}

export interface RetirementResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

export interface RetirementContext {
  readonly balances: readonly BalancePoint[];
  readonly holdings: readonly HoldingPoint[];
  readonly accountKinds: ReadonlyMap<string, BalanceKind>;
  readonly displayName: (account: string, ending: string) => string;
  readonly alreadyExplained: ReadonlySet<string>;
}

/** A row of the account itself that says what was paid in. */
function isOwnDeposit(entry: ClassifiedEntry, key: string): boolean {
  if (entry.excluded || entry.category !== EXACT_RETIREMENT_INCOME_NAME) return false;
  return accountKey(entry.account, entry.accountEnding) === key;
}

/** A row that spends inside a retirement account buys something there; it is no spending. */
function outOfSpending(entry: ClassifiedEntry, ctx: RetirementContext): ClassifiedEntry {
  if (entry.excluded || entry.kind !== SPENDING) return entry;
  const kind = ctx.accountKinds.get(accountKey(entry.account, entry.accountEnding));
  if (kind !== 'retirement_401k' && kind !== 'roth_ira') return entry;
  return {
    ...entry,
    kind: TRANSFER,
    savingsKind: 'retirement',
    place: ctx.displayName(entry.account, entry.accountEnding),
    rule: 'retirement',
  };
}

/** The falls in which an account of the owner's gave away most of what it held. */
function largeFalls({ balances, displayName }: RetirementContext): BalanceDelta[] {
  return [...groupBalances(balances).values()]
    .filter((points) => ROLLOVER_KINDS.has(points.at(-1)?.kind))
    .flatMap((points) => deltasOf(points, displayName(points[0]?.account ?? '', points[0]?.accountEnding ?? ''), 7))
    .filter(
      ({ deltaCents, prevCents }) => -deltaCents >= MIN_LUMP_CENTS && -deltaCents >= prevCents * ROLLOVER_LEAST_SHARE,
    );
}

/** Whether a lump is money that left another retirement account: a mailed check takes weeks. */
function isRollover({ day, cents }: Step, key: string, falls: readonly BalanceDelta[]): boolean {
  if (cents < MIN_LUMP_CENTS) return false;
  return falls.some((fall) => {
    const days = daysBetween(fall.toDay, day);
    if (fall.key === key || days < -ARRIVAL_DAYS || days > ROLLOVER_DAYS) return false;
    return Math.abs(-fall.deltaCents - cents) <= cents * ROLLOVER_TOLERANCE;
  });
}

/** Estimates payroll deposits into 401(k) accounts from their balances. */
export function estimateRetirementContributions(
  entries: readonly ClassifiedEntry[],
  ctx: RetirementContext,
): RetirementResult {
  const cleaned = entries.map((entry) => outOfSpending(entry, ctx));
  const explainedDeltas = new Set<string>(ctx.alreadyExplained);
  const plans = [...groupBalances(ctx.balances).values()]
    .filter((points) => points.at(-1)?.kind === 'retirement_401k')
    .map(steadyBalances);
  if (plans.length === 0) return { entries: cleaned, explainedDeltas };

  const paydays = findPaydays(cleaned);
  const falls = largeFalls(ctx);
  const securities = securityPrices(ctx.holdings);
  const added: ClassifiedEntry[] = [];
  for (const points of plans) {
    const first = points[0];
    if (first === undefined) continue;
    const key = accountKey(first.account, first.accountEnding);
    const place = ctx.displayName(first.account, first.accountEnding);
    const allDeltas = deltasOf(points, place, ARRIVAL_DAYS);
    const deltas = allDeltas.filter((delta) => !explainedDeltas.has(deltaId(delta)));
    const countedDays = [
      ...allDeltas.filter((delta) => explainedDeltas.has(deltaId(delta))).map(({ toDay }) => toDay),
      ...cleaned.filter((entry) => isOwnDeposit(entry, key)).map(({ day }) => day),
    ];
    const days = apart([...paydays, ...lumpDays(deltas, paydays)]);
    const steps = stepsAt(days, points, yardsticksFor(points, securities), countedDays).map((step) =>
      step !== null && isRollover(step, key, falls) ? null : step,
    );
    for (const { day, cents } of depositsOf(steps)) {
      for (const delta of deltas)
        if (delta.deltaCents > 0 && delta.toDay >= addDays(day, -1) && delta.toDay <= addDays(day, AFTER_DAYS))
          explainedDeltas.add(deltaId(delta));
      added.push({
        day,
        merchant: `${place}存入（估算）`,
        amountCents: -cents,
        kind: INCOME,
        category: RETIREMENT_INCOME_NAME,
        parentCategory: RETIREMENT_INCOME_NAME,
        account: first.account,
        accountEnding: first.accountEnding,
        excluded: false,
        estimated: true,
        synthetic: true,
        sourceKind: 'retirement',
        savingsKind: 'retirement',
        place,
        rule: 'retirement',
      });
    }
  }
  return { entries: [...cleaned, ...added], explainedDeltas };
}
