/**
 * Holdings-driven equity vesting, retirement contributions, 100x anomaly guard, and cross-brokerage security transfer
 * detection. When daily holdings data is present for an account's date span, replaces balance-jump estimation with
 * exact `(new_units - prev_units) * same_day_price` calculations while strictly excluding:
 * - 100x unit-count anomalies (e.g. short-term Treasury bills quoted at face value vs 100-unit price),
 * - stock splits / price rescales (units * price unchanged),
 * - same-security transfers between brokerage accounts (decrease in A matches increase in B), and
 * - intra-account rebalances or stock sales into settlement money-market funds (net value change cancels out).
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
const MIN_COMPLETE_HOLDING_COVERAGE = 0.5;
const ANOMALY_QTY_MIN = 50;
const ANOMALY_QTY_MAX = 200;
const SPLIT_RATIO_MIN = 1.8;
const SPLIT_VALUE_TOLERANCE = 0.08;
const TRANSFER_QTY_TOLERANCE = 0.01;
const TRANSFER_QTY_FLOOR_MICROS = 1_000;
const ROTH_TX_MATCH_DAYS = 5;
const ROTH_TX_TOLERANCE = 0.1;
const ROTH_TX_FLOOR_CENTS = 2_000;
const ROTH_NAME_PATTERN = /\broth\b|\bira\b/i;

export interface HoldingSpan {
  readonly start: string;
  readonly end: string;
}

/** Whether `toDay` falls inside a half-open consecutive holdings transition span `(start, end]`. */
export function isHoldingCoveredDay(spans: readonly HoldingSpan[] | undefined, toDay: string): boolean {
  return spans?.some((span) => toDay > span.start && toDay <= span.end) ?? false;
}

export interface HoldingsResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly matches: readonly BalanceTransferMatch[];
  readonly explainedDeltas: ReadonlySet<string>;
  /** Accounts whose equity/retirement inflows are covered by consecutive complete holding days `(start, end]`. */
  readonly coveredSpans: ReadonlyMap<string, readonly HoldingSpan[]>;
  /** Count of holding rows or transitions skipped due to 100x unit-count anomalies. */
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

/** Intermediate holdings state carried from pre-transfer security pairing to post-transfer income emission. */
export interface PreparedHoldings {
  readonly deltas: readonly HoldingDelta[];
  readonly transferredIds: ReadonlySet<string>;
  readonly coveredSpans: ReadonlyMap<string, readonly HoldingSpan[]>;
  readonly anomalyCount: number;
}

export interface SecurityTransferResult {
  readonly entries: readonly ClassifiedEntry[];
  readonly matches: readonly BalanceTransferMatch[];
  readonly explainedDeltas: ReadonlySet<string>;
  readonly prepared: PreparedHoldings;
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
  if (prev.unitsMicros <= 0 || curr.unitsMicros <= 0 || prev.priceMicros <= 0 || curr.priceMicros <= 0) return false;
  const qtyRatio = curr.unitsMicros / prev.unitsMicros;
  const priceRatio = curr.priceMicros / prev.priceMicros;
  const inverseMove =
    (qtyRatio >= SPLIT_RATIO_MIN && priceRatio <= 1 / SPLIT_RATIO_MIN) ||
    (qtyRatio <= 1 / SPLIT_RATIO_MIN && priceRatio >= SPLIT_RATIO_MIN);
  if (!inverseMove) return false;
  const prevVal = holdingValueCents(prev.unitsMicros, prev.priceMicros);
  const currVal = holdingValueCents(curr.unitsMicros, curr.priceMicros);
  if (prevVal <= 0) return false;
  return Math.abs(currVal - prevVal) <= Math.max(10_000, Math.round(prevVal * SPLIT_VALUE_TOLERANCE));
}

function buildCoveredSpans(daysByAccount: ReadonlyMap<string, ReadonlySet<string>>): Map<string, HoldingSpan[]> {
  const coveredSpans = new Map<string, HoldingSpan[]>();
  for (const [acctKey, daySet] of daysByAccount) {
    const days = [...daySet].sort();
    const spans: HoldingSpan[] = [];
    for (let index = 1; index < days.length; index++) {
      const start = days[index - 1];
      const end = days[index];
      if (start === undefined || end === undefined) continue;
      const gap = daysBetween(start, end);
      if (gap > 0 && gap <= MAX_HOLDING_GAP_DAYS) spans.push({ start, end });
    }
    if (spans.length > 0) coveredSpans.set(acctKey, spans);
  }
  return coveredSpans;
}

function groupHoldings(
  holdings: readonly HoldingPoint[],
  balanceMap: ReadonlyMap<string, number>,
): {
  readonly series: Map<string, HoldingPoint[]>;
  readonly coveredSpans: Map<string, HoldingSpan[]>;
  readonly anomalyCount: number;
} {
  const validPoints: { readonly point: HoldingPoint; readonly acctKey: string }[] = [];
  const valueByAccountDay = new Map<string, number>();
  let anomalyCount = 0;

  for (const point of holdings) {
    if (point.unitsMicros > 0 && point.priceMicros <= 0) continue;
    const acctKey = accountKey(point.account, point.accountEnding);
    const value = holdingValueCents(point.unitsMicros, point.priceMicros);
    const bal = balanceMap.get(`${point.day}\0${acctKey}`);
    if (bal !== undefined && bal >= ANOMALY_BALANCE_FLOOR && value >= bal * ANOMALY_BALANCE_MULTIPLE) {
      anomalyCount += 1;
      continue;
    }
    const dayKey = `${point.day}\0${acctKey}`;
    valueByAccountDay.set(dayKey, (valueByAccountDay.get(dayKey) ?? 0) + value);
    validPoints.push({ point, acctKey });
  }

  const bySeries = new Map<string, Map<string, HoldingPoint>>();
  const completeDaysByAccount = new Map<string, Set<string>>();
  for (const { point, acctKey } of validPoints) {
    const dayKey = `${point.day}\0${acctKey}`;
    const bal = balanceMap.get(dayKey);
    const totalValue = valueByAccountDay.get(dayKey) ?? 0;
    if (
      bal !== undefined &&
      bal >= ANOMALY_BALANCE_FLOOR &&
      totalValue < Math.round(bal * MIN_COMPLETE_HOLDING_COVERAGE)
    )
      continue;
    const acctDays = completeDaysByAccount.get(acctKey) ?? new Set<string>();
    acctDays.add(point.day);
    completeDaysByAccount.set(acctKey, acctDays);
    const security = point.security.toUpperCase();
    const seriesKey = `${acctKey}\0${security}`;
    const days = bySeries.get(seriesKey) ?? new Map<string, HoldingPoint>();
    days.set(point.day, { ...point, security });
    bySeries.set(seriesKey, days);
  }

  const series = new Map<string, HoldingPoint[]>();
  for (const [key, days] of bySeries)
    series.set(
      key,
      [...days.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0)),
    );
  return { series, coveredSpans: buildCoveredSpans(completeDaysByAccount), anomalyCount };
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
      const deltaQty = curr.unitsMicros - prev.unitsMicros;
      if (deltaQty === 0) continue;
      if (prev.unitsMicros > 0 && curr.unitsMicros > 0) {
        if (isStockSplitOrRescale(prev, curr)) continue;
        if (isHundredXRatio(curr.unitsMicros / prev.unitsMicros)) {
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

function matchingBalanceDeltaIds(
  balances: readonly BalancePoint[],
  delta: Pick<HoldingDelta, 'acctKey' | 'fromDay' | 'toDay'>,
  displayName: (account: string, ending: string) => string,
): string[] {
  const ids: string[] = [];
  for (const points of groupBalances(balances).values()) {
    const latest = points.at(-1);
    if (latest === undefined || accountKey(latest.account, latest.accountEnding) !== delta.acctKey) continue;
    const name = displayName(latest.account, latest.accountEnding);
    for (const balDelta of deltasOf(points, name, MAX_HOLDING_GAP_DAYS)) {
      if (balDelta.toDay > delta.fromDay && Math.abs(daysBetween(balDelta.toDay, delta.toDay)) <= 1) {
        ids.push(deltaId(balDelta));
      }
    }
  }
  return ids;
}

function markMatchingBalanceDeltas(
  balances: readonly BalancePoint[],
  delta: Pick<HoldingDelta, 'acctKey' | 'fromDay' | 'toDay'>,
  displayName: (account: string, ending: string) => string,
  explained: Set<string>,
): void {
  for (const id of matchingBalanceDeltaIds(balances, delta, displayName)) explained.add(id);
}

function savingsKindFor(kind: BalanceKind | undefined): 'investment' | 'retirement' | 'savings' {
  if (kind === 'retirement_401k' || kind === 'roth_ira') return 'retirement';
  if (kind === 'savings' || kind === 'cd') return 'savings';
  return 'investment';
}

function netByAccountAndDay(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  acceptKind: (kind: BalanceKind | undefined) => boolean,
): Map<string, { readonly sample: HoldingDelta; netCents: number }> {
  const byAccountAndDay = new Map<string, { readonly sample: HoldingDelta; netCents: number }>();
  for (const delta of deltas) {
    if (transferredIds.has(delta.id) || !acceptKind(delta.kind) || delta.priceMicros <= 0) continue;
    const key = `${delta.acctKey}\0${delta.toDay}`;
    const value = holdingValueCents(delta.deltaQtyMicros, delta.priceMicros);
    const current = byAccountAndDay.get(key) ?? { sample: delta, netCents: 0 };
    current.netCents += value;
    byAccountAndDay.set(key, current);
  }
  return byAccountAndDay;
}

function isRothTransferMatch(entry: ClassifiedEntry, sample: HoldingDelta, netCents: number): boolean {
  if (entry.excluded || entry.kind !== TRANSFER || entry.amountCents === 0) return false;
  if (Math.abs(daysBetween(entry.day, sample.toDay)) > ROTH_TX_MATCH_DAYS) return false;
  const amount = Math.abs(entry.amountCents);
  const limit = Math.max(ROTH_TX_FLOOR_CENTS, Math.round(Math.max(amount, netCents) * ROTH_TX_TOLERANCE));
  if (Math.abs(amount - netCents) > limit) return false;
  if (accountKey(entry.account, entry.accountEnding) === sample.acctKey) return entry.amountCents < 0;
  if (entry.amountCents <= 0) return false;
  if (entry.place === sample.displayName || entry.savingsKind === 'retirement') return true;
  const merchantLower = entry.merchant.toLowerCase();
  const acctLower = sample.account.toLowerCase();
  return (acctLower !== '' && merchantLower.includes(acctLower)) || ROTH_NAME_PATTERN.test(entry.merchant);
}

function emitEquityFromHoldings(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  explainedDeltas: Set<string>,
): ClassifiedEntry[] {
  // Net across all securities per (stock_plan account, day) so selling stock into a settlement money-market fund cancels out.
  const byAccountAndDay = netByAccountAndDay(deltas, transferredIds, (kind) => kind === 'stock_plan');
  const out: ClassifiedEntry[] = [];
  for (const { sample, netCents } of byAccountAndDay.values()) {
    if (netCents < MIN_HOLDING_INCOME_CENTS) continue;
    markMatchingBalanceDeltas(balances, sample, displayName, explainedDeltas);
    out.push({
      day: sample.toDay,
      merchant: EXACT_EQUITY_INCOME_NAME,
      amountCents: -netCents,
      kind: INCOME,
      category: EXACT_EQUITY_INCOME_NAME,
      parentCategory: EXACT_EQUITY_INCOME_NAME,
      account: sample.account,
      accountEnding: sample.accountEnding,
      excluded: false,
      estimated: false,
      synthetic: true,
      sourceKind: 'equity',
      savingsKind: 'investment',
      place: sample.displayName,
      rule: 'equity-income',
    });
  }
  return out;
}

interface RetirementEmitContext {
  readonly entries: readonly ClassifiedEntry[];
  readonly balances: readonly BalancePoint[];
  readonly displayName: (account: string, ending: string) => string;
  readonly alreadyExplained: ReadonlySet<string>;
  readonly explainedDeltas: Set<string>;
}

function emitRetirementFromHoldings(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  ctx: RetirementEmitContext,
): ClassifiedEntry[] {
  const byAccountAndDay = netByAccountAndDay(
    deltas,
    transferredIds,
    (kind) => kind === 'retirement_401k' || kind === 'roth_ira',
  );
  const out: ClassifiedEntry[] = [];
  for (const { sample, netCents } of byAccountAndDay.values()) {
    if (netCents < MIN_HOLDING_INCOME_CENTS) continue;
    const balanceIds = matchingBalanceDeltaIds(ctx.balances, sample, ctx.displayName);
    for (const id of balanceIds) ctx.explainedDeltas.add(id);
    const payrollDirect = sample.kind === 'retirement_401k';
    if (!payrollDirect) {
      const explainedBefore = balanceIds.some((id) => ctx.alreadyExplained.has(id));
      const hasTransferRow = ctx.entries.some((entry) => isRothTransferMatch(entry, sample, netCents));
      if (explainedBefore || hasTransferRow) continue;
    }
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

/**
 * Step 1 (before `inferBalanceTransfers`): filters 100x unit-count anomalies and pairs same-security cross-brokerage
 * transfers into paired out/in TRANSFER rows while marking both accounts' balance deltas explained so balance transfer
 * inference never double-counts them.
 */
export function inferSecurityTransfers(
  entries: readonly ClassifiedEntry[],
  ctx: HoldingsContext,
): SecurityTransferResult {
  const { balances, holdings, accountKinds, displayName, alreadyExplained } = ctx;
  const explainedDeltas = new Set<string>(alreadyExplained);
  if (holdings.length === 0) {
    return {
      entries: [...entries],
      matches: [],
      explainedDeltas,
      prepared: { deltas: [], transferredIds: new Set(), coveredSpans: new Map(), anomalyCount: 0 },
    };
  }

  const balanceMap = positiveBalancesByDay(balances);
  const { series, coveredSpans, anomalyCount: rowAnomalies } = groupHoldings(holdings, balanceMap);
  const { deltas, jumpAnomalies } = collectHoldingDeltas(series, accountKinds, displayName);
  const { pairs, usedIds: transferredIds } = pairSecurityTransfers(deltas);
  const added: ClassifiedEntry[] = [];
  const matches: BalanceTransferMatch[] = [];

  // Critical Guard #2: Same-security cross-account transfers are paired internal transfers, NEVER income.
  for (const [drop, rise] of pairs) {
    const qty = Math.round((-drop.deltaQtyMicros + rise.deltaQtyMicros) / 2);
    const price = rise.priceMicros > 0 ? rise.priceMicros : drop.priceMicros;
    const cents = holdingValueCents(qty, price);
    markMatchingBalanceDeltas(balances, drop, displayName, explainedDeltas);
    markMatchingBalanceDeltas(balances, rise, displayName, explainedDeltas);
    if (cents <= 0) continue;
    matches.push({
      fromKey: drop.acctKey,
      toKey: rise.acctKey,
      fromDisplay: drop.displayName,
      toDisplay: rise.displayName,
      day: drop.toDay,
      cents,
    });
    // Emit paired out (+cents on drop) and in (-cents on rise) rows on the same day so savings.ts pairs them cleanly
    // (-cents on drop, +cents on rise, net $0 savings).
    added.push(
      {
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
        rule: 'holdings',
      },
      {
        day: drop.toDay,
        merchant: `转仓自${drop.displayName}（${drop.security}）`,
        amountCents: -cents,
        kind: TRANSFER,
        category: '',
        parentCategory: '',
        account: rise.account,
        accountEnding: rise.accountEnding,
        excluded: false,
        synthetic: true,
        savingsKind: savingsKindFor(rise.kind),
        rule: 'holdings',
      },
    );
  }

  return {
    entries: [...entries, ...added],
    matches,
    explainedDeltas,
    prepared: { deltas, transferredIds, coveredSpans, anomalyCount: rowAnomalies + jumpAnomalies },
  };
}

/**
 * Step 2 (after `inferBalanceTransfers`): emits exact equity vesting and retirement contributions from prepared
 * holdings, skipping Roth IRA deposits already covered by an existing or balance-inferred transfer.
 */
export function emitHoldingIncome(
  entries: readonly ClassifiedEntry[],
  prepared: PreparedHoldings,
  ctx: Pick<HoldingsContext, 'balances' | 'displayName' | 'alreadyExplained'>,
): Omit<HoldingsResult, 'matches'> {
  const explainedDeltas = new Set<string>(ctx.alreadyExplained);
  if (prepared.deltas.length === 0) {
    return {
      entries: [...entries],
      explainedDeltas,
      coveredSpans: prepared.coveredSpans,
      anomalyCount: prepared.anomalyCount,
    };
  }
  const equityRows = emitEquityFromHoldings(
    prepared.deltas,
    prepared.transferredIds,
    ctx.balances,
    ctx.displayName,
    explainedDeltas,
  );
  const retirementRows = emitRetirementFromHoldings(prepared.deltas, prepared.transferredIds, {
    entries,
    balances: ctx.balances,
    displayName: ctx.displayName,
    alreadyExplained: ctx.alreadyExplained,
    explainedDeltas,
  });
  return {
    entries: [...entries, ...equityRows, ...retirementRows],
    explainedDeltas,
    coveredSpans: prepared.coveredSpans,
    anomalyCount: prepared.anomalyCount,
  };
}

/** Convenience wrapper running both security-transfer pairing and holding income emission in one call. */
export function analyzeHoldings(entries: readonly ClassifiedEntry[], ctx: HoldingsContext): HoldingsResult {
  const transfers = inferSecurityTransfers(entries, ctx);
  const income = emitHoldingIncome(transfers.entries, transfers.prepared, {
    balances: ctx.balances,
    displayName: ctx.displayName,
    alreadyExplained: transfers.explainedDeltas,
  });
  return { ...income, matches: transfers.matches };
}
