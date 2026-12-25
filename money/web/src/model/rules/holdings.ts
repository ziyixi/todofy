/**
 * Holdings-driven equity vesting, retirement contributions, 100x anomaly guard, and cross-brokerage security transfer
 * detection. When daily holdings data is present for an account's date span, replaces balance-jump estimation with
 * exact `(new_qty - prev_qty) * same_day_price` calculations while strictly excluding:
 * - 100x quantity anomalies (e.g. short-term Treasury bills quoted at face value vs 100-unit price),
 * - stock splits / price rescales (qty * price unchanged),
 * - same-security transfers between brokerage accounts (qty decrease in A matches qty increase in B), and
 * - intra-account retirement fund rebalances (net value change across securities on the same day cancels out).
 */
import {
  accountKey,
  daysBetween,
  deltaId,
  deltasOf,
  EXACT_EQUITY_INCOME_NAME,
  EXACT_RETIREMENT_INCOME_NAME,
  groupBalances,
  holdingValueCents,
  INCOME,
  TRANSFER,
  type BalanceKind,
  type BalancePoint,
  type BalanceTransferMatch,
  type ClassifiedEntry,
  type HoldingPoint,
} from './types.ts';

const MAX_HOLDING_GAP_DAYS = 14;
const MIN_TRANSFER_MATCH_DAYS = -2;
const MAX_TRANSFER_MATCH_DAYS = 7;
const MIN_HOLDING_INCOME_CENTS = 1_000;
const ANOMALY_BALANCE_FLOOR = 10_000;
const ANOMALY_BALANCE_MULTIPLE = 10;
const ANOMALY_QTY_MIN = 50;
const ANOMALY_QTY_MAX = 200;
const SPLIT_RATIO_MIN = 1.8;
const SPLIT_VALUE_TOLERANCE = 0.08;
const TRANSFER_QTY_TOLERANCE = 0.01;
const TRANSFER_QTY_FLOOR_MICROS = 1_000;

export interface HoldingSpan {
  readonly start: string;
  readonly end: string;
}

export interface HoldingsResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly matches: readonly BalanceTransferMatch[];
  readonly explainedDeltas: ReadonlySet<string>;
  /** Accounts whose equity/retirement inflows are covered by holdings over `[start, end]`. */
  readonly coveredSpans: ReadonlyMap<string, HoldingSpan>;
  /** Count of holding rows or transitions skipped due to 100x quantity anomalies. */
  readonly anomalyCount: number;
}

interface HoldingDelta {
  readonly id: string;
  readonly acctKey: string;
  readonly account: string;
  readonly accountEnding: string;
  readonly displayName: string;
  readonly kind: BalanceKind | undefined;
  readonly security: string;
  readonly fromDay: string;
  readonly toDay: string;
  readonly deltaQtyMicros: number;
  readonly priceMicros: number;
}

function positiveBalancesByDay(balances: readonly BalancePoint[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const point of balances) {
    if (point.balanceCents <= 0) continue;
    const key = `${point.day}\0${accountKey(point.account, point.accountEnding)}`;
    sums.set(key, (sums.get(key) ?? 0) + point.balanceCents);
  }
  return sums;
}

function isHundredXRatio(ratio: number): boolean {
  return (
    (ratio >= ANOMALY_QTY_MIN && ratio <= ANOMALY_QTY_MAX) ||
    (ratio >= 1 / ANOMALY_QTY_MAX && ratio <= 1 / ANOMALY_QTY_MIN)
  );
}

function isStockSplitOrRescale(prev: HoldingPoint, curr: HoldingPoint): boolean {
  if (prev.quantityMicros <= 0 || curr.quantityMicros <= 0 || prev.priceMicros <= 0 || curr.priceMicros <= 0)
    return false;
  const qtyRatio = curr.quantityMicros / prev.quantityMicros;
  const priceRatio = curr.priceMicros / prev.priceMicros;
  const inverseMove =
    (qtyRatio >= SPLIT_RATIO_MIN && priceRatio <= 1 / SPLIT_RATIO_MIN) ||
    (qtyRatio <= 1 / SPLIT_RATIO_MIN && priceRatio >= SPLIT_RATIO_MIN);
  if (!inverseMove) return false;
  const prevVal = holdingValueCents(prev.quantityMicros, prev.priceMicros);
  const currVal = holdingValueCents(curr.quantityMicros, curr.priceMicros);
  if (prevVal <= 0) return false;
  return Math.abs(currVal - prevVal) <= Math.max(10_000, Math.round(prevVal * SPLIT_VALUE_TOLERANCE));
}

function groupHoldings(
  holdings: readonly HoldingPoint[],
  balanceMap: ReadonlyMap<string, number>,
): {
  readonly series: Map<string, HoldingPoint[]>;
  readonly coveredSpans: Map<string, HoldingSpan>;
  readonly anomalyCount: number;
} {
  const bySeries = new Map<string, Map<string, HoldingPoint>>();
  const coveredSpans = new Map<string, HoldingSpan>();
  let anomalyCount = 0;

  for (const point of holdings) {
    const acctKey = accountKey(point.account, point.accountEnding);
    const bal = balanceMap.get(`${point.day}\0${acctKey}`);
    if (bal !== undefined && bal >= ANOMALY_BALANCE_FLOOR) {
      const value = holdingValueCents(point.quantityMicros, point.priceMicros);
      if (value >= bal * ANOMALY_BALANCE_MULTIPLE) {
        anomalyCount += 1;
        continue;
      }
    }
    const span = coveredSpans.get(acctKey);
    if (span === undefined) coveredSpans.set(acctKey, { start: point.day, end: point.day });
    else
      coveredSpans.set(acctKey, {
        start: point.day < span.start ? point.day : span.start,
        end: point.day > span.end ? point.day : span.end,
      });
    const seriesKey = `${acctKey}\0${point.security.toUpperCase()}`;
    const days = bySeries.get(seriesKey) ?? new Map<string, HoldingPoint>();
    days.set(point.day, { ...point, security: point.security.toUpperCase() });
    bySeries.set(seriesKey, days);
  }

  const series = new Map<string, HoldingPoint[]>();
  for (const [key, days] of bySeries)
    series.set(
      key,
      [...days.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    );
  return { series, coveredSpans, anomalyCount };
}

function collectHoldingDeltas(
  series: ReadonlyMap<string, readonly HoldingPoint[]>,
  accountKinds: ReadonlyMap<string, BalanceKind>,
  displayName: (account: string, ending: string) => string,
): { readonly deltas: HoldingDelta[]; readonly jumpAnomalies: number } {
  const deltas: HoldingDelta[] = [];
  let jumpAnomalies = 0;

  for (const points of series.values()) {
    for (let index = 1; index < points.length; index++) {
      const prev = points[index - 1];
      const curr = points[index];
      if (prev === undefined || curr === undefined) continue;
      const gap = daysBetween(prev.day, curr.day);
      if (gap <= 0 || gap > MAX_HOLDING_GAP_DAYS) continue;
      const deltaQty = curr.quantityMicros - prev.quantityMicros;
      if (deltaQty === 0) continue;
      if (prev.quantityMicros > 0 && curr.quantityMicros > 0) {
        if (isStockSplitOrRescale(prev, curr)) continue;
        if (isHundredXRatio(curr.quantityMicros / prev.quantityMicros)) {
          jumpAnomalies += 1;
          continue;
        }
      }
      const acctKey = accountKey(curr.account, curr.accountEnding);
      const priceMicros = curr.priceMicros > 0 ? curr.priceMicros : prev.priceMicros;
      deltas.push({
        id: `${acctKey}\0${curr.security}\0${prev.day}\0${curr.day}`,
        acctKey,
        account: curr.account,
        accountEnding: curr.accountEnding,
        displayName: displayName(curr.account, curr.accountEnding),
        kind: accountKinds.get(acctKey),
        security: curr.security,
        fromDay: prev.day,
        toDay: curr.day,
        deltaQtyMicros: deltaQty,
        priceMicros,
      });
    }
  }
  return { deltas, jumpAnomalies };
}

function pairSecurityTransfers(deltas: readonly HoldingDelta[]): {
  readonly pairs: readonly [HoldingDelta, HoldingDelta][];
  readonly usedIds: ReadonlySet<string>;
} {
  const drops = deltas.filter((delta) => delta.deltaQtyMicros < 0);
  const rises = deltas.filter((delta) => delta.deltaQtyMicros > 0);
  const candidates: { readonly drop: HoldingDelta; readonly rise: HoldingDelta; readonly score: number }[] = [];

  for (const drop of drops) {
    const outQty = -drop.deltaQtyMicros;
    for (const rise of rises) {
      if (drop.acctKey === rise.acctKey || drop.security !== rise.security) continue;
      const offset = daysBetween(drop.toDay, rise.toDay);
      if (offset < MIN_TRANSFER_MATCH_DAYS || offset > MAX_TRANSFER_MATCH_DAYS) continue;
      const diff = Math.abs(outQty - rise.deltaQtyMicros);
      const limit = Math.max(
        TRANSFER_QTY_FLOOR_MICROS,
        Math.round(Math.max(outQty, rise.deltaQtyMicros) * TRANSFER_QTY_TOLERANCE),
      );
      if (diff > limit) continue;
      candidates.push({ drop, rise, score: diff * 10 + Math.abs(offset) });
    }
  }
  candidates.sort((a, b) => a.score - b.score);
  const usedIds = new Set<string>();
  const pairs: [HoldingDelta, HoldingDelta][] = [];
  for (const { drop, rise } of candidates) {
    if (usedIds.has(drop.id) || usedIds.has(rise.id)) continue;
    usedIds.add(drop.id);
    usedIds.add(rise.id);
    pairs.push([drop, rise]);
  }
  return { pairs, usedIds };
}

function markMatchingBalanceDeltas(
  balances: readonly BalancePoint[],
  acctKey: string,
  day: string,
  displayName: (account: string, ending: string) => string,
  explained: Set<string>,
): void {
  for (const points of groupBalances(balances).values()) {
    const latest = points.at(-1);
    if (latest === undefined || accountKey(latest.account, latest.accountEnding) !== acctKey) continue;
    const name = displayName(latest.account, latest.accountEnding);
    for (const delta of deltasOf(points, name, MAX_HOLDING_GAP_DAYS)) {
      if (Math.abs(daysBetween(delta.toDay, day)) <= 1) explained.add(deltaId(delta));
    }
  }
}

function savingsKindFor(kind: BalanceKind | undefined): 'investment' | 'retirement' | 'savings' {
  if (kind === 'retirement_401k' || kind === 'roth_ira') return 'retirement';
  if (kind === 'savings' || kind === 'cd') return 'savings';
  return 'investment';
}

function emitRetirementFromHoldings(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  explainedDeltas: Set<string>,
): ClassifiedEntry[] {
  const byAccountAndDay = new Map<string, { readonly sample: HoldingDelta; netCents: number }>();
  for (const delta of deltas) {
    if (transferredIds.has(delta.id)) continue;
    if (delta.kind !== 'retirement_401k' && delta.kind !== 'roth_ira') continue;
    if (delta.priceMicros <= 0) continue;
    const key = `${delta.acctKey}\0${delta.toDay}`;
    const value = holdingValueCents(delta.deltaQtyMicros, delta.priceMicros);
    const current = byAccountAndDay.get(key) ?? { sample: delta, netCents: 0 };
    current.netCents += value;
    byAccountAndDay.set(key, current);
  }
  const out: ClassifiedEntry[] = [];
  for (const { sample, netCents } of byAccountAndDay.values()) {
    if (netCents < MIN_HOLDING_INCOME_CENTS) continue;
    markMatchingBalanceDeltas(balances, sample.acctKey, sample.toDay, displayName, explainedDeltas);
    const payrollDirect = sample.kind === 'retirement_401k';
    out.push({
      day: sample.toDay,
      merchant: `${sample.displayName}存入`,
      amountCents: -netCents,
      kind: payrollDirect ? INCOME : TRANSFER,
      category: payrollDirect ? EXACT_RETIREMENT_INCOME_NAME : '',
      parentCategory: payrollDirect ? EXACT_RETIREMENT_INCOME_NAME : '',
      account: sample.account,
      accountEnding: sample.accountEnding,
      excluded: false,
      estimated: false,
      synthetic: true,
      sourceKind: 'retirement',
      savingsKind: 'retirement',
      place: sample.displayName,
      rule: 'retirement',
    });
  }
  return out;
}

export interface HoldingsContext {
  readonly balances: readonly BalancePoint[];
  readonly holdings: readonly HoldingPoint[];
  readonly accountKinds: ReadonlyMap<string, BalanceKind>;
  readonly displayName: (account: string, ending: string) => string;
  readonly alreadyExplained: ReadonlySet<string>;
}

/** Derives exact equity vesting, retirement contributions, and cross-brokerage security transfers from daily holdings. */
export function analyzeHoldings(entries: readonly ClassifiedEntry[], ctx: HoldingsContext): HoldingsResult {
  const { balances, holdings, accountKinds, displayName, alreadyExplained } = ctx;
  const explainedDeltas = new Set<string>(alreadyExplained);
  if (holdings.length === 0) {
    return { entries: [...entries], matches: [], explainedDeltas, coveredSpans: new Map(), anomalyCount: 0 };
  }

  const balanceMap = positiveBalancesByDay(balances);
  const { series, coveredSpans, anomalyCount: rowAnomalies } = groupHoldings(holdings, balanceMap);
  const { deltas, jumpAnomalies } = collectHoldingDeltas(series, accountKinds, displayName);
  const { pairs, usedIds: transferredIds } = pairSecurityTransfers(deltas);
  const added: ClassifiedEntry[] = [];
  const matches: BalanceTransferMatch[] = [];

  // Critical Guard #2: Same-security cross-account transfers are internal transfers, NEVER income.
  for (const [drop, rise] of pairs) {
    const qty = Math.round((-drop.deltaQtyMicros + rise.deltaQtyMicros) / 2);
    const price = rise.priceMicros > 0 ? rise.priceMicros : drop.priceMicros;
    const cents = holdingValueCents(qty, price);
    markMatchingBalanceDeltas(balances, drop.acctKey, drop.toDay, displayName, explainedDeltas);
    markMatchingBalanceDeltas(balances, rise.acctKey, rise.toDay, displayName, explainedDeltas);
    if (cents <= 0) continue;
    matches.push({
      fromKey: drop.acctKey,
      toKey: rise.acctKey,
      fromDisplay: drop.displayName,
      toDisplay: rise.displayName,
      day: drop.toDay,
      cents,
    });
    added.push({
      day: drop.toDay,
      merchant: `转仓到${rise.displayName}（${drop.security}）`,
      amountCents: cents,
      kind: TRANSFER,
      category: '',
      parentCategory: '',
      account: drop.account,
      accountEnding: drop.accountEnding,
      excluded: false,
      synthetic: true,
      place: rise.displayName,
      savingsKind: savingsKindFor(rise.kind),
      rule: 'holdings',
    });
  }

  // Exact equity vesting: (new_qty - prev_qty) * same_day_price on stock_plan accounts.
  for (const delta of deltas) {
    if (transferredIds.has(delta.id) || delta.deltaQtyMicros <= 0 || delta.kind !== 'stock_plan') continue;
    if (delta.priceMicros <= 0) continue;
    const vestCents = holdingValueCents(delta.deltaQtyMicros, delta.priceMicros);
    if (vestCents < MIN_HOLDING_INCOME_CENTS) continue;
    markMatchingBalanceDeltas(balances, delta.acctKey, delta.toDay, displayName, explainedDeltas);
    added.push({
      day: delta.toDay,
      merchant: EXACT_EQUITY_INCOME_NAME,
      amountCents: -vestCents,
      kind: INCOME,
      category: EXACT_EQUITY_INCOME_NAME,
      parentCategory: EXACT_EQUITY_INCOME_NAME,
      account: delta.account,
      accountEnding: delta.accountEnding,
      excluded: false,
      estimated: false,
      synthetic: true,
      sourceKind: 'equity',
      savingsKind: 'investment',
      place: delta.displayName,
      rule: 'equity-income',
    });
  }

  // Exact retirement contributions: net (new_units - prev_units) * unit_price across securities per day.
  added.push(...emitRetirementFromHoldings(deltas, transferredIds, balances, displayName, explainedDeltas));

  return {
    entries: [...entries, ...added],
    matches,
    explainedDeltas,
    coveredSpans,
    anomalyCount: rowAnomalies + jumpAnomalies,
  };
}
