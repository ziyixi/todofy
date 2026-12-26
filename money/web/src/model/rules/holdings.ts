/**
 * What the daily holdings say exactly about a stock plan: `(new shares - old shares) * that day's price`. Where the
 * plan's holdings are complete, they replace the estimates from its balance: a price move changes no shares. Never
 * counted:
 * - units off by 100x (a short Treasury bill quoted at face value beside a price for 100),
 * - stock splits and price rescales (units * price unchanged),
 * - a security that moves between brokerage accounts (it leaves A and arrives in B), and
 * - the cash of a sale, which shows up to a week after the shares are gone.
 * A security that is no longer listed is gone when the rest adds up to the balance: a plan that was sold empty starts
 * again from nothing with its next vest. A row whose units are always 0 only carries a price (market.ts), and so do all
 * rows of a 401(k): retirement.ts says why its units are not counted.
 */
import { monthOf } from '../months.ts';
import { securityPrices, type PriceSeries } from './market.ts';
import {
  accountKey,
  CASH_FUND,
  daysBetween,
  deltaId,
  deltasOf,
  EXACT_EQUITY_INCOME_NAME,
  groupBalances,
  holdingValueCents,
  INCOME,
  TRANSFER,
  type BalanceDelta,
  type BalanceKind,
  type BalancePoint,
  type ClassifiedEntry,
  type HoldingPoint,
  type ReviewItem,
} from './types.ts';

const MAX_HOLDING_GAP_DAYS = 14;
const MIN_TRANSFER_MATCH_DAYS = -2;
const MAX_TRANSFER_MATCH_DAYS = 7;
const MIN_HOLDING_INCOME_CENTS = 1_000;
const ANOMALY_BALANCE_FLOOR = 10_000;
const ANOMALY_BALANCE_MULTIPLE = 10;
const MIN_COMPLETE_HOLDING_COVERAGE = 0.9;
const ANOMALY_QTY_MIN = 50;
const ANOMALY_QTY_MAX = 200;
/** 5-for-4: no price falls this much on the day of a vest of the same size. */
const SPLIT_RATIO_MIN = 1.2;
const SPLIT_VALUE_TOLERANCE = 0.08;
const TRANSFER_QTY_TOLERANCE = 0.01;
const TRANSFER_QTY_FLOOR_MICROS = 1_000;
/** A security is missing from a day when its last value is this many times what the day's rows leave unexplained. */
const GONE_CLEARLY = 4;
/** A day without an answer may read like an empty account; it was none when the same units are back so soon. */
const GLITCH_DAYS = 7;
/** How long the cash of a sale may take to show in the account. */
const SETTLE_DAYS = 7;
/** What the price of a sale may be above that of the day's row. */
const SALE_PRICE_SLACK = 0.1;

export interface HoldingSpan {
  readonly start: string;
  readonly end: string;
}

/** Whether `toDay` falls inside a half-open consecutive holdings transition span `(start, end]`. */
export function isHoldingCoveredDay(spans: readonly HoldingSpan[] | undefined, toDay: string): boolean {
  return spans?.some((span) => toDay > span.start && toDay <= span.end) ?? false;
}

export interface HoldingsResult {
  readonly review: readonly ReviewItem[];
  readonly entries: readonly ClassifiedEntry[];
  readonly explainedDeltas: ReadonlySet<string>;
  /** Accounts whose inflows are covered by consecutive complete holding days `(start, end]`. */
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
  readonly priceKnownOnDay: boolean;
}

/** Intermediate holdings state carried from pre-transfer security pairing to post-transfer income emission. */
export interface PreparedHoldings {
  readonly deltas: readonly HoldingDelta[];
  readonly transferredIds: ReadonlySet<string>;
  readonly coveredSpans: ReadonlyMap<string, readonly HoldingSpan[]>;
  readonly balanceDeltas: ReadonlyMap<string, readonly BalanceDelta[]>;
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
  for (const { days } of accounts.values()) dropGlitches(days);
}

function hasSameUnits(a: HoldingDay, b: HoldingDay): boolean {
  if (a.points.size !== b.points.size) return false;
  return [...a.points].every(([security, { unitsMicros }]) => b.points.get(security)?.unitsMicros === unitsMicros);
}

/** Removes the empty days between two days on which the account holds the very same. */
function dropGlitches(days: Map<string, HoldingDay>): void {
  let before: string | undefined;
  let empty: string[] = [];
  for (const day of [...days.keys()].sort()) {
    const held = days.get(day);
    if (held === undefined) continue;
    if (held.points.size === 0) {
      empty.push(day);
      continue;
    }
    const earlier = before === undefined ? undefined : days.get(before);
    if (before !== undefined && earlier !== undefined && daysBetween(before, day) <= GLITCH_DAYS)
      if (hasSameUnits(earlier, held)) for (const each of empty) days.delete(each);
    before = day;
    empty = [];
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
  const firstBalance = new Map<string, string>();
  for (const dayKey of balanceMap.keys()) {
    const [day, acctKey] = [dayKey.slice(0, dayKey.indexOf('\0')), dayKey.slice(dayKey.indexOf('\0') + 1)];
    if (day < (firstBalance.get(acctKey) ?? '9999-12-31')) firstBalance.set(acctKey, day);
  }
  const series = new Map<string, HoldingPoint[]>();
  const completeDays = new Map<string, Set<string>>();
  for (const [acctKey, own] of accounts) {
    const balanceOn = (day: string): number | undefined => balanceMap.get(`${day}\0${acctKey}`);
    const days = [...own.days.keys()].sort().filter((day) => {
      const balance = balanceOn(day);
      const value = own.days.get(day)?.valueCents ?? 0;
      // Without a balance only rows that hold something say anything, but for the time before the account's first one.
      if (balance === undefined) return value > 0 || day < (firstBalance.get(acctKey) ?? '');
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
  prices: ReadonlyMap<string, PriceSeries>,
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
      // A missing position can still have a quote elsewhere. A prior close cannot establish sale proceeds.
      const priceOnDay = curr.priceMicros || prices.get(curr.security.trim())?.get(curr.day);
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
        priceMicros: priceOnDay ?? prev.priceMicros,
        priceKnownOnDay: priceOnDay !== undefined,
      });
    }
  }
  return { deltas, jumpAnomalies };
}

/** The employer alone puts shares into a stock plan, and only another retirement account sends any to a 401(k). */
function mayReceive(rise: HoldingDelta, drop: HoldingDelta): boolean {
  if (rise.kind === 'stock_plan') return false;
  return rise.kind !== 'retirement_401k' || drop.kind === 'retirement_401k';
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
      if (drop.acctKey === rise.acctKey || drop.security !== rise.security || !mayReceive(rise, drop)) continue;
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

/** The balance changes of every account, by its key. */
function balanceDeltasByAccount(
  balances: readonly BalancePoint[],
  displayName: (account: string, ending: string) => string,
): Map<string, BalanceDelta[]> {
  const all = new Map<string, BalanceDelta[]>();
  for (const points of groupBalances(balances).values()) {
    const latest = points.at(-1);
    if (latest === undefined) continue;
    const key = accountKey(latest.account, latest.accountEnding);
    const deltas = deltasOf(points, displayName(latest.account, latest.accountEnding), MAX_HOLDING_GAP_DAYS);
    all.set(key, [...(all.get(key) ?? []), ...deltas]);
  }
  return all;
}

function markMatchingBalanceDeltas(
  balanceDeltas: ReadonlyMap<string, readonly BalanceDelta[]>,
  delta: Pick<HoldingDelta, 'acctKey' | 'fromDay' | 'toDay'>,
  explained: Set<string>,
): void {
  for (const each of balanceDeltas.get(delta.acctKey) ?? [])
    if (each.toDay > delta.fromDay && Math.abs(daysBetween(each.toDay, delta.toDay)) <= 1) explained.add(deltaId(each));
}

function savingsKindFor(kind: BalanceKind | undefined): 'investment' | 'retirement' | 'savings' {
  if (kind === 'retirement_401k' || kind === 'roth_ira') return 'retirement';
  if (kind === 'savings' || kind === 'cd') return 'savings';
  return 'investment';
}

interface Vest {
  readonly delta: HoldingDelta;
  readonly cents: number;
}

/** What was sold and has not shown as cash yet. */
interface Sale {
  readonly day: string;
  readonly baseCents: number;
  readonly maxCents: number;
  readonly quoted: boolean;
  cents: number;
}

/** Pay the principal of all eligible sales before using any price allowance. Never carry unused slack past settlement. */
function settleCash(sales: Sale[], day: string, cash: number): { income: number; review: number } {
  const open = sales.filter((sale) => sale.cents > 0 && daysBetween(sale.day, day) <= SETTLE_DAYS);
  const uncertain = open.some((sale) => !sale.quoted) && cash > open.reduce((sum, sale) => sum + sale.cents, 0);
  if (uncertain) {
    // Only close the unquoted sales whose price range was exceeded; keep unrelated quoted sales open for later settlement.
    for (const sale of open) {
      if (!sale.quoted) sale.cents = 0;
    }
    return { income: 0, review: cash };
  }
  let left = cash;
  for (const sale of open) {
    const principal = sale.baseCents - (sale.maxCents - sale.cents);
    const used = Math.min(left, principal);
    sale.cents -= used;
    left -= used;
  }
  for (const sale of open) {
    const used = Math.min(left, sale.cents);
    sale.cents -= used;
    left -= used;
    const enough = sale.quoted ? sale.baseCents : Math.round(sale.baseCents * 0.85);
    if (sale.maxCents - sale.cents >= enough) sale.cents = 0;
  }
  return { income: left, review: 0 };
}

/**
 * What the employer added to one plan. New shares are a vest. So is new cash that no sale of the days before explains:
 * shares that vested and were sold between two looks.
 */
function vestsOf(deltas: readonly HoldingDelta[], review: ReviewItem[]): Vest[] {
  const sales: Sale[] = [];
  const byDay = new Map<string, HoldingDelta[]>();
  for (const delta of deltas) byDay.set(delta.toDay, [...(byDay.get(delta.toDay) ?? []), delta]);
  return [...byDay]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([day, sameDay]) => {
      let shares = 0;
      let cash = 0;
      sameDay.sort((a, b) => a.security.localeCompare(b.security));
      for (const { security, deltaQtyMicros, priceMicros, priceKnownOnDay } of sameDay) {
        const value = holdingValueCents(Math.abs(deltaQtyMicros), priceMicros);
        if (CASH_FUND.test(security)) {
          if (deltaQtyMicros > 0) cash += value;
        } else if (deltaQtyMicros > 0) {
          shares += value;
        } else {
          const maxCents = Math.round(value * (priceKnownOnDay ? 1 + SALE_PRICE_SLACK : 1.5));
          sales.push({ day, baseCents: value, quoted: priceKnownOnDay, maxCents, cents: maxCents });
        }
      }
      // Proceeds can explain cash, never newly issued shares, regardless of the order of the rows.
      const [delta] = sameDay;
      if (delta === undefined) return [];
      const settled = settleCash(sales, day, cash);
      if (settled.review > 0) {
        review.push({
          id: `sale:${day}:${delta.acctKey}`,
          day,
          month: monthOf(day),
          title: '股票清仓后现金入账',
          account: delta.displayName,
          cents: settled.review,
          reason: '股票清仓缺当日报价，现金入账超出前日估值区间，暂不自动计入收入',
          source: 'balance_jump',
        });
      }
      const cents = shares + settled.income;
      return cents < MIN_HOLDING_INCOME_CENTS && settled.review === 0 ? [] : [{ delta, cents }];
    });
}

function emitVests(prepared: PreparedHoldings, explainedDeltas: Set<string>, review: ReviewItem[]): ClassifiedEntry[] {
  const byPlan = new Map<string, HoldingDelta[]>();
  for (const delta of prepared.deltas) {
    if (prepared.transferredIds.has(delta.id) || delta.kind !== 'stock_plan' || delta.priceMicros <= 0) continue;
    byPlan.set(delta.acctKey, [...(byPlan.get(delta.acctKey) ?? []), delta]);
  }
  const vests = [...byPlan.values()].flatMap((deltas) => vestsOf(deltas, review));
  for (const { delta } of vests) markMatchingBalanceDeltas(prepared.balanceDeltas, delta, explainedDeltas);
  return vests
    .filter(({ cents }) => cents >= MIN_HOLDING_INCOME_CENTS)
    .map(({ delta, cents }) => {
      return {
        day: delta.toDay,
        merchant: EXACT_EQUITY_INCOME_NAME,
        amountCents: -cents,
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
      prepared: {
        deltas: [],
        transferredIds: new Set(),
        coveredSpans: new Map(),
        balanceDeltas: new Map(),
        anomalyCount: 0,
      },
    };
  }

  const balanceMap = balancesByDay(balances);
  const { series, coveredSpans, anomalyCount: rowAnomalies } = groupHoldings(holdings, balanceMap);
  const { deltas, jumpAnomalies } = collectHoldingDeltas(series, securityPrices(holdings), accountKinds, displayName);
  const { pairs, usedIds: transferredIds } = pairSecurityTransfers(deltas);
  const balanceDeltas = balanceDeltasByAccount(balances, displayName);
  for (const [key, kind] of accountKinds) if (kind === 'retirement_401k') coveredSpans.delete(key);
  const added: ClassifiedEntry[] = [];

  // Critical Guard #2: Same-security cross-account transfers are paired internal transfers, NEVER income.
  for (const [drop, rise] of pairs) {
    const qty = Math.round((-drop.deltaQtyMicros + rise.deltaQtyMicros) / 2);
    const price = rise.priceMicros > 0 ? rise.priceMicros : drop.priceMicros;
    const cents = holdingValueCents(qty, price);
    markMatchingBalanceDeltas(balanceDeltas, drop, explainedDeltas);
    markMatchingBalanceDeltas(balanceDeltas, rise, explainedDeltas);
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
    prepared: {
      deltas,
      transferredIds,
      coveredSpans,
      balanceDeltas,
      anomalyCount: rowAnomalies + jumpAnomalies,
    },
  };
}

/** Step 2 (after `inferBalanceTransfers`): emits exact equity vesting from prepared holdings. */
export function emitHoldingIncome(
  entries: readonly ClassifiedEntry[],
  prepared: PreparedHoldings,
  alreadyExplained: ReadonlySet<string>,
): HoldingsResult {
  const explainedDeltas = new Set<string>(alreadyExplained);
  const review: ReviewItem[] = [];
  const vests = emitVests(prepared, explainedDeltas, review);
  const { coveredSpans, anomalyCount } = prepared;
  return { entries: [...entries, ...vests], review, explainedDeltas, coveredSpans, anomalyCount };
}

/** Convenience wrapper running both security-transfer pairing and holding income emission in one call. */
export function analyzeHoldings(entries: readonly ClassifiedEntry[], ctx: HoldingsContext): HoldingsResult {
  const transfers = inferSecurityTransfers(entries, ctx);
  return emitHoldingIncome(transfers.entries, transfers.prepared, transfers.explainedDeltas);
}
