/**
 * Rule 6: company stock as income, where no daily holdings say the vested units exactly (holdings.ts).
 * - While the ledger knows no stock plan, the only trace of a vest is the money its broker sends after the sale: a
 *   deposit into a bank account from a broker that the owner never sends money to. That is what the vest brought in,
 *   after the taxes withheld. The same goes for shares sold as they vest, which the plan never shows. When the plan held
 *   enough in the two weeks before, the deposit is only the sale of shares already counted when they vested.
 * - A stock plan has daily balances and no rows. Its balance rising out of nothing, or by a step no price makes in a
 *   day, is a vest. The share price is taken off where the ledger has it. A smaller step stays uncounted: a good day of
 *   the share price looks the same.
 */
import { isHoldingCoveredDay, type HoldingSpan } from './holdings.ts';
import { PriceLookup, securityPrices } from './market.ts';
import {
  accountKey,
  CASH_FUND,
  daysBetween,
  deltaId,
  deltasOf,
  EQUITY_INCOME_NAME,
  groupBalances,
  holdingValueCents,
  INCOME,
  median,
  SPENDING,
  steadyBalances,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
  type RawEntry,
} from './types.ts';

const MAX_VEST_GAP_DAYS = 7;
const MIN_VEST_CENTS = 100_000;
/** One share seldom moves this much in a day, results included. */
const MIN_VEST_RATIO = 0.12;
const DEFAULT_DAILY_PCT = 0.015;
const MIN_SALE_CENTS = 10_000;
/** A sale reaches the bank within this many days, and the plan held at least this share of it before. */
const SALE_DAYS = 14;
const SALE_LEAST_HELD = 0.5;
const PLAN_BROKERS =
  /\b(?:schwab|e\s*\*?\s*trade|etrade|morgan\s+stanley|shareworks|solium|computershare|equatex|carta|equityzen|stockplan(?:connect)?|netbenefits)\b|股票计划|股票归属/i;
const BANK_KINDS = new Set<BalanceKind | undefined>([undefined, 'checking', 'savings']);

function typicalDailyMovePct(deltas: readonly BalanceDelta[]): number {
  const daily = deltas
    .filter((delta) => delta.prevCents > 0 && delta.gapDays <= 3)
    .map((delta) => Math.abs(delta.deltaCents) / (delta.prevCents * Math.sqrt(delta.gapDays)));
  if (daily.length < 4) return DEFAULT_DAILY_PCT;
  return Math.min(0.04, Math.max(0.005, median(daily)));
}

function isVestingJump(delta: BalanceDelta, dailyPct: number): boolean {
  if (delta.deltaCents < MIN_VEST_CENTS) return false;
  if (delta.prevCents <= 0) return true;
  const pct = delta.deltaCents / delta.prevCents;
  const threshold = Math.max(MIN_VEST_RATIO, dailyPct * 3 * Math.sqrt(delta.gapDays));
  return pct >= threshold;
}

function brokerOf(text: string): string | undefined {
  return PLAN_BROKERS.exec(text)?.[0]
    .toLowerCase()
    .replace(/[^a-z\u4e00-\u9fff]/g, '');
}

/** The brokers that are the owner's own: with an account in the ledger, or sent money from one. */
function ownBrokers(entries: readonly ClassifiedEntry[], balances: readonly BalancePoint[]): Set<string> {
  const accounts = balances.filter(({ kind }) => kind !== 'stock_plan').map(({ account }) => account);
  const sentTo = entries.filter(({ excluded, amountCents }) => !excluded && amountCents > 0);
  const texts = [...accounts, ...entries.map(({ account }) => account), ...sentTo.map(({ merchant }) => merchant)];
  return new Set(texts.flatMap((text) => brokerOf(text) ?? []));
}

/** What the stock plans were worth by day, as far as their vests are counted: by a lasting balance or by holdings. */
function planWorth(
  balances: readonly BalancePoint[],
  holdings: readonly HoldingPoint[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
): Map<string, number> {
  const worth = new Map<string, number>();
  const plans = [...groupBalances(balances).values()].filter((points) => points.at(-1)?.kind === 'stock_plan');
  for (const { day, balanceCents } of plans.flatMap(steadyBalances))
    worth.set(day, (worth.get(day) ?? 0) + balanceCents);
  const held = new Map<string, number>();
  for (const { day, account, accountEnding, unitsMicros, priceMicros } of holdings)
    if (accountKinds.get(accountKey(account, accountEnding)) === 'stock_plan')
      held.set(day, (held.get(day) ?? 0) + holdingValueCents(unitsMicros, priceMicros));
  for (const [day, cents] of held) worth.set(day, Math.max(worth.get(day) ?? 0, cents));
  return worth;
}

/** Counts what the broker of a stock plan sent to the bank for shares that no plan of the ledger held before. */
export function countStockSales(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  holdings: readonly HoldingPoint[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
): ClassifiedEntry[] {
  const worth = [...planWorth(balances, holdings, accountKinds)];
  const isCountedSale = ({ day, amountCents }: ClassifiedEntry): boolean =>
    worth.some(([planDay, cents]) => {
      const days = daysBetween(planDay, day);
      return days >= 0 && days <= SALE_DAYS && cents >= -amountCents * SALE_LEAST_HELD;
    });
  const own = ownBrokers(entries, balances);
  return entries.map((entry) => {
    const broker = brokerOf(entry.merchant);
    if (broker === undefined || own.has(broker) || entry.excluded) return entry;
    if (entry.kind === SPENDING || entry.amountCents > -MIN_SALE_CENTS) return entry;
    if (!BANK_KINDS.has(accountKinds.get(accountKey(entry.account, entry.accountEnding)))) return entry;
    if (isCountedSale(entry))
      return entry.kind === INCOME ? { ...entry, kind: TRANSFER, category: '', parentCategory: '' } : entry;
    return {
      ...entry,
      kind: INCOME,
      category: EQUITY_INCOME_NAME,
      parentCategory: EQUITY_INCOME_NAME,
      estimated: true,
      sourceKind: 'equity',
      rule: 'equity-income',
    };
  });
}

function accountsWithOriginalTransactions(
  entries: readonly ClassifiedEntry[],
  originalRawEntries?: readonly RawEntry[],
): Set<string> {
  const source: readonly RawEntry[] =
    originalRawEntries ?? entries.filter((entry) => entry.synthetic !== true && entry.estimated !== true);
  return new Set(
    source.filter((entry) => !entry.excluded).map((entry) => accountKey(entry.account, entry.accountEnding)),
  );
}

export interface EquityIncomeResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
}

export interface EquityIncomeOptions {
  readonly originalRawEntries?: readonly RawEntry[];
  readonly holdings?: readonly HoldingPoint[];
  readonly coveredByHoldings?: ReadonlyMap<string, readonly HoldingSpan[]>;
}

/** Takes the move of the share price off a plan's balance changes, where the ledger has the prices of its shares. */
function withoutPriceMove(holdings: readonly HoldingPoint[], acctKey: string): (delta: BalanceDelta) => BalanceDelta {
  const own = holdings.filter(
    ({ account, accountEnding, security }) =>
      accountKey(account, accountEnding) === acctKey && !CASH_FUND.test(security),
  );
  const shares = own.at(-1)?.security.trim().toUpperCase();
  const prices = shares === undefined ? undefined : securityPrices(holdings).get(shares);
  if (prices === undefined) return (delta) => delta;
  const lookup = new PriceLookup(prices);
  return (delta) => {
    const [from, to] = [lookup.at(delta.fromDay, 0), lookup.at(delta.toDay, 0)];
    if (from === null || to === null) return delta;
    return { ...delta, deltaCents: delta.deltaCents - Math.round(delta.prevCents * (to / from - 1)) };
  };
}

/** Estimates employer stock vesting income from stock-plan accounts with zero original raw transaction rows. */
export function estimateEquityIncome(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  alreadyExplained: ReadonlySet<string>,
  options: EquityIncomeOptions = {},
): EquityIncomeResult {
  const accountsWithTx = accountsWithOriginalTransactions(entries, options.originalRawEntries);
  const grouped = groupBalances(balances);
  const estimated: ClassifiedEntry[] = [];
  const explainedDeltas = new Set<string>(alreadyExplained);

  for (const points of grouped.values()) {
    const latest = points.at(-1);
    if (latest === undefined || latest.kind !== 'stock_plan') continue;
    const acctKey = accountKey(latest.account, latest.accountEnding);
    if (accountsWithTx.has(acctKey)) continue;
    const covered = options.coveredByHoldings?.get(acctKey);
    const name = displayName(latest.account, latest.accountEnding);
    const deltas = deltasOf(points, name, MAX_VEST_GAP_DAYS).map(withoutPriceMove(options.holdings ?? [], acctKey));
    const dailyPct = typicalDailyMovePct(deltas);
    for (const delta of deltas) {
      if (isHoldingCoveredDay(covered, delta.toDay)) continue;
      const id = deltaId(delta);
      if (explainedDeltas.has(id) || !isVestingJump(delta, dailyPct)) continue;
      explainedDeltas.add(id);
      estimated.push({
        day: delta.toDay,
        merchant: EQUITY_INCOME_NAME,
        amountCents: -delta.deltaCents,
        kind: INCOME,
        category: EQUITY_INCOME_NAME,
        parentCategory: EQUITY_INCOME_NAME,
        account: delta.account,
        accountEnding: delta.accountEnding,
        excluded: false,
        estimated: true,
        synthetic: true,
        sourceKind: 'equity',
        savingsKind: 'investment',
        place: name,
        rule: 'equity-income',
      });
    }
  }

  return { entries: [...entries, ...estimated], explainedDeltas };
}
