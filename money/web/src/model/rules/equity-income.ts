/**
 * Rule 6: company stock as income, where no daily holdings say the vested units exactly (holdings.ts).
 * - While the ledger knows no stock plan, the only trace of a vest is the money its broker sends after the sale: a
 *   deposit into a bank account from a broker that the owner never sends money to. That is what the vest brought in,
 *   after the taxes withheld. From the plan's first balance on, such a deposit is only the sale of shares already
 *   counted when they vested.
 * - A stock plan has daily balances and no rows. Its balance rising out of nothing, or by a step no price makes in a
 *   day, is a vest. A smaller step stays uncounted: a good day of the share price looks the same.
 */
import { isHoldingCoveredDay, type HoldingSpan } from './holdings.ts';
import {
  accountKey,
  deltaId,
  deltasOf,
  EQUITY_INCOME_NAME,
  groupBalances,
  INCOME,
  median,
  SPENDING,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type RawEntry,
} from './types.ts';

const MAX_VEST_GAP_DAYS = 7;
const MIN_VEST_CENTS = 100_000;
/** One share seldom moves this much in a day, results included. */
const MIN_VEST_RATIO = 0.12;
const DEFAULT_DAILY_PCT = 0.015;
const MIN_SALE_CENTS = 10_000;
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

/** Counts what the broker of a stock plan sent to the bank, as long as the ledger does not know the plan itself. */
export function countStockSales(
  entries: readonly ClassifiedEntry[],
  balances: readonly BalancePoint[],
  accountKinds: ReadonlyMap<string, BalanceKind>,
): ClassifiedEntry[] {
  const planDays = balances.filter(({ kind }) => kind === 'stock_plan').map(({ day }) => day);
  const firstPlanDay = planDays.reduce((first, day) => (day < first ? day : first), '9999-12-31');
  const own = ownBrokers(entries, balances);
  return entries.map((entry) => {
    const broker = brokerOf(entry.merchant);
    if (broker === undefined || own.has(broker) || entry.excluded || entry.day >= firstPlanDay) return entry;
    if (entry.kind === SPENDING || entry.amountCents > -MIN_SALE_CENTS) return entry;
    if (!BANK_KINDS.has(accountKinds.get(accountKey(entry.account, entry.accountEnding)))) return entry;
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
  readonly coveredByHoldings?: ReadonlyMap<string, readonly HoldingSpan[]>;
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
    const deltas = deltasOf(points, name, MAX_VEST_GAP_DAYS);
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
