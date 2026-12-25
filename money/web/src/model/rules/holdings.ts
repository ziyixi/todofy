/**
 * What the daily holdings say exactly: `(new units - old units) * that day's price`. Where an account's holdings are
 * complete, they replace the estimates from its balance: a price move changes no units. Never counted:
 * - units off by 100x (a short Treasury bill quoted at face value beside a price for 100),
 * - stock splits and price rescales (units * price unchanged),
 * - a security that moves between brokerage accounts (it leaves A and arrives in B), and
 * - exchanges inside an account, or a sale into its cash fund (the changes of the day cancel out).
 * A security that is no longer listed is gone when the rest adds up to the balance: a plan that was sold empty starts
 * again from nothing with its next vest. A row whose units are always 0 only carries a price (market.ts).
 */
import {
  accountKey,
  CASH_FUND,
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
/** A security is missing from a day when its last value is this many times what the day's rows leave unexplained. */
const GONE_CLEARLY = 4;
/** A fund whose "units" are dollars at a price of 1: a change this small is a price move, a larger one an exchange. */
const DOLLAR_PRICE_MICROS = 1_000_000;
/** Its price is worked out from a value in cents, so it may miss 1 by a little. */
const DOLLAR_PRICE_TOLERANCE = 1_000;
const DOLLAR_FUND_MOVE = 0.05;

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
  readonly prevQtyMicros: number;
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
  readonly explainedDeltas: ReadonlySet<string>;
  readonly prepared: PreparedHoldings;
}

function balancesByDay(balances: readonly BalancePoint[]): Map<string, number> {
  const sums = new Map<string, number>();
  for (const point of balances) {
    if (point.balanceCents < 0) continue;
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

/** One account's holdings of one day, as far as they can be trusted. */
interface HoldingDay {
  readonly points: Map<string, HoldingPoint>;
  valueCents: number;
}

interface AccountHoldings {
  readonly account: string;
  readonly accountEnding: string;
  readonly days: Map<string, HoldingDay>;
}

interface GroupedHoldings {
  readonly series: Map<string, HoldingPoint[]>;
  readonly coveredSpans: Map<string, HoldingSpan[]>;
  readonly anomalyCount: number;
}

/** The rows by account and day, without the ones whose units are off by 100x and those that only carry a price. */
function readHoldings(
  holdings: readonly HoldingPoint[],
  balanceMap: ReadonlyMap<string, number>,
): { readonly accounts: Map<string, AccountHoldings>; readonly anomalyCount: number } {
  const seriesKey = (point: HoldingPoint): string =>
    `${accountKey(point.account, point.accountEnding)}\0${point.security.toUpperCase()}`;
  const held = new Set(holdings.filter(({ unitsMicros }) => unitsMicros > 0).map(seriesKey));
  const accounts = new Map<string, AccountHoldings>();
  let anomalyCount = 0;
  for (const point of holdings) {
    if (!held.has(seriesKey(point)) || (point.unitsMicros > 0 && point.priceMicros <= 0)) continue;
    const acctKey = accountKey(point.account, point.accountEnding);
    const value = holdingValueCents(point.unitsMicros, point.priceMicros);
    const balance = balanceMap.get(`${point.day}\0${acctKey}`) ?? 0;
    if (balance >= ANOMALY_BALANCE_FLOOR && value >= balance * ANOMALY_BALANCE_MULTIPLE) {
      anomalyCount += 1;
      continue;
    }
    const { account, accountEnding } = point;
    const own = accounts.get(acctKey) ?? { account, accountEnding, days: new Map<string, HoldingDay>() };
    accounts.set(acctKey, own);
    const day = own.days.get(point.day) ?? { points: new Map<string, HoldingPoint>(), valueCents: 0 };
    own.days.set(point.day, day);
    const security = point.security.toUpperCase();
    day.points.set(security, { ...point, security });
    day.valueCents += value;
  }
  return { accounts, anomalyCount };
}

/** An account whose balance is known and near nothing holds nothing, whether or not it has a row that day. */
function addEmptyDays(accounts: ReadonlyMap<string, AccountHoldings>, balanceMap: ReadonlyMap<string, number>): void {
  for (const [dayKey, balance] of balanceMap) {
    const at = dayKey.indexOf('\0');
    const days = accounts.get(dayKey.slice(at + 1))?.days;
    const day = dayKey.slice(0, at);
    if (days !== undefined && balance < ANOMALY_BALANCE_FLOOR && !days.has(day))
      days.set(day, { points: new Map<string, HoldingPoint>(), valueCents: 0 });
  }
}

/** Whether the rows of a day add up to the balance without `missing`: then the account no longer holds it. */
function isGone(day: HoldingDay, balance: number | undefined, missing: HoldingPoint): boolean {
  if (balance === undefined) return false;
  const value = holdingValueCents(missing.unitsMicros, missing.priceMicros);
  return Math.abs(balance - day.valueCents) * GONE_CLEARLY <= value;
}

/** Adds the days on which an account no longer, or not yet, held a security, with 0 units. */
function withZeroDays(
  security: string,
  own: AccountHoldings,
  days: readonly string[],
  balanceOn: (day: string) => number | undefined,
): HoldingPoint[] {
  const out: HoldingPoint[] = [];
  const zero = (day: string): HoldingPoint => ({
    day,
    account: own.account,
    accountEnding: own.accountEnding,
    security,
    unitsMicros: 0,
    priceMicros: 0,
  });
  days.forEach((day, index) => {
    const held = own.days.get(day);
    const point = held?.points.get(security);
    const last = out.at(-1);
    if (held === undefined) return;
    if (point !== undefined) {
      const before = days[index - 1];
      const earlier = before === undefined ? undefined : own.days.get(before);
      if (last === undefined && before !== undefined && earlier !== undefined && point.unitsMicros > 0)
        if (isGone(earlier, balanceOn(before), point)) out.push(zero(before));
      out.push(point);
    } else if (last !== undefined && (last.unitsMicros === 0 || isGone(held, balanceOn(day), last))) {
      out.push(zero(day));
    }
  });
  return out;
}

function groupHoldings(holdings: readonly HoldingPoint[], balanceMap: ReadonlyMap<string, number>): GroupedHoldings {
  const { accounts, anomalyCount } = readHoldings(holdings, balanceMap);
  addEmptyDays(accounts, balanceMap);
  const series = new Map<string, HoldingPoint[]>();
  const completeDays = new Map<string, Set<string>>();
  for (const [acctKey, own] of accounts) {
    const balanceOn = (day: string): number | undefined => balanceMap.get(`${day}\0${acctKey}`);
    const days = [...own.days.keys()].sort().filter((day) => {
      const balance = balanceOn(day) ?? 0;
      const value = own.days.get(day)?.valueCents ?? 0;
      return balance < ANOMALY_BALANCE_FLOOR || value >= Math.round(balance * MIN_COMPLETE_HOLDING_COVERAGE);
    });
    completeDays.set(acctKey, new Set(days));
    const securities = new Set(days.flatMap((day) => [...(own.days.get(day)?.points.keys() ?? [])]));
    for (const security of securities)
      series.set(`${acctKey}\0${security}`, withZeroDays(security, own, days, balanceOn));
  }
  return { series, coveredSpans: buildCoveredSpans(completeDays), anomalyCount };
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
        prevQtyMicros: prev.unitsMicros,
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

interface DayNet {
  readonly sample: HoldingDelta;
  readonly netCents: number;
}

/** A fund that the source gives in dollars at a price of 1, so its price moves look like units. */
function isDollarFund({ priceMicros, security }: HoldingDelta): boolean {
  return Math.abs(priceMicros - DOLLAR_PRICE_MICROS) <= DOLLAR_PRICE_TOLERANCE && !CASH_FUND.test(security);
}

/** What a day's changes add up to; a dollar fund only counts for the other side of an exchange. */
function netOf(deltas: readonly HoldingDelta[]): number {
  let units = 0;
  let dollars = 0;
  for (const delta of deltas) {
    const value = holdingValueCents(delta.deltaQtyMicros, delta.priceMicros);
    if (!isDollarFund(delta)) units += value;
    else if (Math.abs(delta.deltaQtyMicros) > delta.prevQtyMicros * DOLLAR_FUND_MOVE) dollars += value;
  }
  return Math.sign(units) === -Math.sign(dollars) ? units + dollars : units;
}

function netByAccountAndDay(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  kind: BalanceKind,
): DayNet[] {
  const byAccountAndDay = new Map<string, HoldingDelta[]>();
  for (const delta of deltas) {
    if (transferredIds.has(delta.id) || delta.kind !== kind || delta.priceMicros <= 0) continue;
    const key = `${delta.acctKey}\0${delta.toDay}`;
    byAccountAndDay.set(key, [...(byAccountAndDay.get(key) ?? []), delta]);
  }
  return [...byAccountAndDay.values()].flatMap((sameDay) => {
    const [sample] = sameDay;
    const netCents = netOf(sameDay);
    return sample === undefined || netCents < MIN_HOLDING_INCOME_CENTS ? [] : [{ sample, netCents }];
  });
}

function emitEquityFromHoldings(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  explainedDeltas: Set<string>,
): ClassifiedEntry[] {
  const out: ClassifiedEntry[] = [];
  for (const { sample, netCents } of netByAccountAndDay(deltas, transferredIds, 'stock_plan')) {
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

/** Payroll is what adds units to a 401(k). A Roth IRA gets its money from the bank, whose row says it. */
function emitRetirementFromHoldings(
  deltas: readonly HoldingDelta[],
  transferredIds: ReadonlySet<string>,
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
  explainedDeltas: Set<string>,
): ClassifiedEntry[] {
  return netByAccountAndDay(deltas, transferredIds, 'retirement_401k').map(({ sample, netCents }) => {
    markMatchingBalanceDeltas(balances, sample, displayName, explainedDeltas);
    return {
      day: sample.toDay,
      merchant: `${sample.displayName}存入`,
      amountCents: -netCents,
      kind: INCOME,
      category: EXACT_RETIREMENT_INCOME_NAME,
      parentCategory: EXACT_RETIREMENT_INCOME_NAME,
      account: sample.account,
      accountEnding: sample.accountEnding,
      excluded: false,
      estimated: false,
      synthetic: true,
      sourceKind: 'retirement',
      savingsKind: 'retirement',
      place: sample.displayName,
      rule: 'retirement',
    };
  });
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
      explainedDeltas,
      prepared: { deltas: [], transferredIds: new Set(), coveredSpans: new Map(), anomalyCount: 0 },
    };
  }

  const balanceMap = balancesByDay(balances);
  const { series, coveredSpans, anomalyCount: rowAnomalies } = groupHoldings(holdings, balanceMap);
  const { deltas, jumpAnomalies } = collectHoldingDeltas(series, accountKinds, displayName);
  const { pairs, usedIds: transferredIds } = pairSecurityTransfers(deltas);
  const added: ClassifiedEntry[] = [];

  // Critical Guard #2: Same-security cross-account transfers are paired internal transfers, NEVER income.
  for (const [drop, rise] of pairs) {
    const qty = Math.round((-drop.deltaQtyMicros + rise.deltaQtyMicros) / 2);
    const price = rise.priceMicros > 0 ? rise.priceMicros : drop.priceMicros;
    const cents = holdingValueCents(qty, price);
    markMatchingBalanceDeltas(balances, drop, displayName, explainedDeltas);
    markMatchingBalanceDeltas(balances, rise, displayName, explainedDeltas);
    if (cents <= 0) continue;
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
    explainedDeltas,
    prepared: { deltas, transferredIds, coveredSpans, anomalyCount: rowAnomalies + jumpAnomalies },
  };
}

/**
 * Step 2 (after `inferBalanceTransfers`): emits exact equity vesting and retirement contributions from prepared
 * holdings.
 */
export function emitHoldingIncome(
  entries: readonly ClassifiedEntry[],
  prepared: PreparedHoldings,
  ctx: Pick<HoldingsContext, 'balances' | 'displayName' | 'alreadyExplained'>,
): HoldingsResult {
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
  const retirementRows = emitRetirementFromHoldings(
    prepared.deltas,
    prepared.transferredIds,
    ctx.balances,
    ctx.displayName,
    explainedDeltas,
  );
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
  return emitHoldingIncome(transfers.entries, transfers.prepared, {
    balances: ctx.balances,
    displayName: ctx.displayName,
    alreadyExplained: transfers.explainedDeltas,
  });
}
